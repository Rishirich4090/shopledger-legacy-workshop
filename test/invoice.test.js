const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const app = require('../server');
const store = require('../lib/store');
const pricing = require('../lib/pricing');
const invoice = require('../lib/invoice');
const reports = require('../lib/reports');

test('rice invoice matches the billed total and GST for one bag with SAVE10', () => {
  const order = {
    items: [{ sku: 'GRN-001', name: 'Indrayani Basmati Rice 5kg', hsn: '1006', price: 640, qty: 1 }],
    coupon: 'SAVE10', subtotal: 640, discount: 64, tax: 28.8, total: 604.8
  };
  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.total, order.total);
  assert.equal(figures.discount, order.discount);
  assert.equal(figures.tax, order.tax);
  assert.equal(figures.cgst, 14.4);
  assert.equal(figures.sgst, 14.4);
  assert.equal(figures.rows[0].gstPercent, 5);
  assert.equal(figures.rows[0].lineTax, 28.8);
});

test('preview, checkout and invoice agree on discounted mixed HSN slabs', async (t) => {
  let db = {
    products: [
      { id: 1, name: 'Rice', hsn: '1006', price: 100, stock: 10 },
      { id: 2, name: 'Ghee', hsn: '0405', price: 200, stock: 10 },
      { id: 3, name: 'Tea', hsn: '0902', price: 100, stock: 10 }
    ],
    orders: [],
    nextOrderId: 1001
  };
  t.mock.method(store, 'read', () => structuredClone(db));
  t.mock.method(store, 'write', (updated) => { db = JSON.parse(JSON.stringify(updated)); });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const basket = {
    items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }, { id: 3, qty: 1 }],
    coupon: ' save10 '
  };
  async function postBasket(path, status) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(basket)
    });
    assert.equal(response.status, status);
    return response.json();
  }

  const preview = await postBasket('/api/pricing/preview', 200);
  const { lines, ...summary } = preview.totals;
  assert.deepEqual(summary, {
    subtotal: 500, discount: 50, taxable: 450, tax: 46.8,
    cgst: 23.4, sgst: 23.4, total: 496.8
  });
  assert.deepEqual(lines.map(({ gstPercent, discount, taxable, tax }) =>
    ({ gstPercent, discount, taxable, tax })), [
    { gstPercent: 5, discount: 20, taxable: 180, tax: 9 },
    { gstPercent: 12, discount: 20, taxable: 180, tax: 21.6 },
    { gstPercent: 18, discount: 10, taxable: 90, tax: 16.2 }
  ]);

  const order = await postBasket('/api/orders', 201);
  assert.deepEqual(db.orders, [order]);
  assert.equal(order.coupon, 'SAVE10');
  assert.equal(order.subtotal, 500);
  assert.equal(order.discount, 50);
  assert.equal(order.tax, 46.8);
  assert.equal(order.total, 496.8);

  const { rows, ...figures } = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures, {
    subtotal: 500, discount: 50, tax: 46.8, cgst: 23.4, sgst: 23.4, total: 496.8
  });
  assert.deepEqual(rows.map(row => [row.gstPercent, row.lineTax]), [[5, 9], [12, 21.6], [18, 16.2]]);
  const response = await fetch(base + '/orders/' + order.id + '/invoice');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Total GST\)<\/td><td[^>]*>₹46\.80</);
  assert.match(html, /Invoice Total<\/td><td[^>]*>₹496\.80</);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('reconciliation matches both GST and total on discounted tea', () => {
  const order = {
    id: 1, items: [{ name: 'Tea', hsn: '0902', price: 500, qty: 1 }],
    coupon: 'SAVE10', subtotal: 500, discount: 50, tax: 81, total: 531
  };
  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.total, 531);
  assert.equal(figures.tax, 81);
  assert.equal(figures.discount, 50);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
  const report = reports.getGstReconciliation({ orders: [order] });
  assert.equal(report.mismatchCount, 0);
  assert.equal(report.rows[0].matched, true);
  assert.equal(report.totalDelta, 0);
});

test('invoice applies the checkout cap on percentage discounts', () => {
  const items = [{ price: 2000, qty: 1, gstRate: 18 }];
  const billed = pricing.computeTotals(items, 'SAVE10');
  const printed = invoice.computeInvoiceFigures({ items, coupon: 'SAVE10' });
  assert.equal(billed.discount, 150);
  assert.equal(billed.total, 2183);
  assert.equal(printed.discount, 150);
  assert.equal(printed.total, 2183);
});

test('invoice sums GST rounded per line as checkout does', () => {
  const items = ['A', 'B'].map(name => ({ name, price: 0.02, qty: 1, gstRate: 18 }));
  const billed = pricing.computeTotals(items, '');
  const printed = invoice.computeInvoiceFigures({ items });
  assert.equal(billed.tax, 0);
  assert.equal(billed.total, 0.04);
  assert.deepEqual(printed.rows.map(row => row.lineTax), [0, 0]);
  assert.equal(printed.tax, 0);
  assert.equal(printed.cgst, 0);
  assert.equal(printed.sgst, 0);
  assert.equal(printed.total, 0.04);
});
