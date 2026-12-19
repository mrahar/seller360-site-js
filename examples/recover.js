/**
 * Cron job: catch up on stock notices, prices and order commands that a
 * missed webhook did not deliver. Run it every few minutes, for example:
 *
 *   *\/5 * * * * cd /srv/shop && node examples/recover.js >> /var/log/seller360.log 2>&1
 */

import { site } from './shop.js';

const counts = await site.recover();
console.log(new Date().toISOString(), 'seller360 recover', counts);
