import { HttpClient } from '@angular/common/http';
import { afterRenderEffect, Component, ElementRef, inject, signal, viewChild } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { CartService } from '../../core/services/cart-service';

interface Message {
  from: 'bot' | 'user';
  text: string;
  image?: string;
}

interface Dish {
  id: number;
  name: string;
}

@Component({
  selector: 'app-chat',
  templateUrl: './chat.html',
  styleUrl: './chat.css',
})
export class Chat {
  private http = inject(HttpClient);
  private cartService = inject(CartService);
  private sessionId = crypto.randomUUID();
  private url = 'http://localhost:5678/webhook/904c069a-6605-42ee-8c16-aef4cf2428b5/chat';
  private photoUrl = 'http://localhost:5678/webhook/photo-search';
  private productsUrl = 'https://restaurantapi.stepacademy.ge/api/products?Take=100&Page=1';
  private list = viewChild<ElementRef<HTMLElement>>('list');
  private dishes: Dish[] = [];
  private photoNote = ''; // what the photo search found, passed to the chatbot with the next message

  isOpen = signal(false);
  loading = signal(false);
  messages = signal<Message[]>([{ from: 'bot', text: 'Hi! 👋 What would you like to eat today?' }]);
  suggestions = ['Best rated dishes', 'Vegetarian options', 'Something spicy'];

  constructor() {
    // scroll to the newest message
    afterRenderEffect(() => {
      this.messages();
      this.loading();
      this.isOpen();
      const el = this.list()?.nativeElement;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }

  submit(box: HTMLInputElement) {
    if (this.loading() || !box.value.trim()) return;
    this.send(box.value.trim());
    box.value = '';
  }

  async send(text: string) {
    if (this.loading()) return;
    this.add('user', text);
    this.loading.set(true);

    // if the customer sent a photo before, tell the chatbot what was found (only once)
    const chatInput = this.photoNote ? `${this.photoNote}\n\nCustomer message: ${text}` : text;
    this.photoNote = '';

    try {
      const { output } = await firstValueFrom(
        this.http.post<{ output: string }>(this.url, {
          action: 'sendMessage',
          sessionId: this.sessionId,
          chatInput,
        }),
      );

      const command = /^(CART|REMOVE|CLEAR)(?::\s*(\{.*\}))?\s*$/gm;
      const reply = output.replace(command, '').replace(/\*\*/g, '').trim();
      if (reply) this.add('bot', reply);

      for (const [, type, json] of output.matchAll(command)) {
        await this.run(type, json);
      }
    } catch {
      this.add('bot', 'Sorry, something went wrong. Please try again.');
    } finally {
      this.loading.set(false);
    }
  }

  // called when the customer picks a photo
  async onPhoto(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // lets the customer choose the same photo again
    if (!file || this.loading()) return;

    if (!file.type.startsWith('image/')) {
      this.add('bot', 'Please choose an image file.');
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      this.add('bot', 'That photo is too big. Please choose one under 8 MB.');
      return;
    }

    await this.sendPhoto(file);
  }

  private async sendPhoto(file: File) {
    // show the photo in the chat as the customer's message
    this.messages.update(list => [
      ...list,
      { from: 'user', text: '', image: URL.createObjectURL(file) },
    ]);
    this.loading.set(true);

    try {
      const body = new FormData();
      body.append('photo', file); // "photo" must match the n8n Photo Webhook field name

      const { answer } = await firstValueFrom(
        this.http.post<{ answer: string }>(this.photoUrl, body),
      );
      const clean = answer.replace(/\*\*/g, '').trim();
      this.add('bot', clean);

      // remember the result, so the chatbot knows what "it" means in the next message
      this.photoNote = `[PHOTO NOTE: the customer sent a food photo, and the photo search answered: "${clean}"]`;
    } catch {
      this.add('bot', "Sorry, I couldn't look at that photo. Please try again.");
    } finally {
      this.loading.set(false);
    }
  }

  private async run(type: string, json?: string) {
    try {
      if (type === 'CLEAR') return await this.clearAll();

      const item = JSON.parse(json ?? '');
      if (type === 'CART') await this.addDish(item.name, item.qty);
      if (type === 'REMOVE') await this.removeDish(item.name);
    } catch {
      this.add('bot', "❌ I couldn't update your cart. Please check that you're signed in.");
    }
  }

  private async addDish(name: string, qty: number) {
    const dish = (await this.getDishes()).find(d => this.same(d.name, name));
    if (!dish) {
      this.add('bot', `❌ I couldn't find "${name}" in the shop.`);
      return;
    }

    const quantity = Math.min(Math.max(Math.trunc(qty) || 1, 1), 20);
    const res = await firstValueFrom(this.cartService.addToCart({ productId: dish.id, quantity }));
    if (res.isSuccess === false) throw new Error(res.error?.message);

    this.add('bot', `✅ Added ${quantity} × ${dish.name} to your cart.`);
  }

  private async removeDish(name: string) {
    const items = (await this.getCartItems()).filter(i => this.same(i.product.name, name));
    if (items.length === 0) {
      this.add('bot', `"${name}" isn't in your cart.`);
      return;
    }

    for (const item of items) {
      const res = await firstValueFrom(this.cartService.removeItem(item.id));
      if (res.isSuccess === false) {
        this.cartService.refresh();
        throw new Error(res.error?.message);
      }
    }

    this.add('bot', `🗑️ Removed ${name} from your cart.`);
  }

  private async clearAll() {
    if ((await this.getCartItems()).length === 0) {
      this.add('bot', 'Your cart is already empty.');
      return;
    }

    const results = await firstValueFrom(this.cartService.clearCart());
    if (results.some(r => r.isSuccess === false)) {
      this.cartService.refresh();
      throw new Error('Clear failed');
    }

    this.add('bot', '🗑️ Your cart is now empty.');
  }

  private async getCartItems() {
    await firstValueFrom(this.cartService.getCart());
    return this.cartService.cart()?.items ?? [];
  }

  private async getDishes() {
    if (this.dishes.length === 0) {
      const res = await firstValueFrom(this.http.get<{ data: any }>(this.productsUrl));
      const data = res.data;
      this.dishes = Array.isArray(data) ? data : (Object.values(data).find(Array.isArray) as Dish[]);
    }
    return this.dishes;
  }

  private same(a: string, b: string) {
    return a.trim().toLowerCase() === b.trim().toLowerCase();
  }

  private add(from: Message['from'], text: string) {
    this.messages.update(list => [...list, { from, text }]);
  }
}