/**
 * Shared setup for the examples: one Client, one store and the Site helper
 * wired to your shop. Replace the `shop` functions with your own database code.
 */

import { Client, FileStore, Refusal, Site, toSiteCurrency } from 'seller360-site';

// Placeholder for your shop's own data layer.
const shop = {
  currency: 'IRT',
  async setStock(row, quantity) { console.log('stock', row, quantity); },
  async setPrice(row, regular, sale, saleFrom, saleTo) { console.log('price', row, regular, sale, saleFrom, saleTo); },
  async markShipped(order, lines) { console.log('shipped', order, lines); },
  async markCancelled(order, lines) { console.log('cancelled', order, lines); },
  async isCancelled(order) { return false; },
  async notifySeller(text) { console.log(text); },
};

export const client = new Client(process.env.S360_SITE_KEY);

// Keep state outside the web root. Use your own Store on the shop database in production.
export const store = new FileStore(process.env.SELLER360_STATE_DIR ?? './.seller360');

export const site = new Site(client, store, {
  async onStock(row, quantity) {
    await shop.setStock(row, quantity);
  },
  async onPrice(row, price) {
    const c = shop.currency;
    await shop.setPrice(
      row,
      toSiteCurrency(price.regularPrice, c),
      toSiteCurrency(price.salePrice, c),
      price.saleFrom,
      price.saleTo,
    );
  },
  async onOrderCommand({ order, action, lines }) {
    if (await shop.isCancelled(order)) throw new Refusal('این سفارش پیش‌تر در سایت لغو شده است.');
    if (action === 'ship') await shop.markShipped(order, lines);
    else await shop.markCancelled(order, lines);
  },
  async onOrderShort({ order }) {
    await shop.notifySeller(`Order ${order} has a stock shortfall.`);
  },
});
