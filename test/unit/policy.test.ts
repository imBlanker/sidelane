import { describe, expect, it } from 'vitest';
import { hostOfUrl, sameSite, siteOf } from '../../src/policy/site.js';
import { assessSensitivity } from '../../src/policy/sensitive.js';
import { conflictReason } from '../../src/policy/conflict.js';
import { DEFAULT_POLICY, mergePolicy } from '../../src/policy/policy.js';

describe('site', () => {
  it('computes registrable domains', () => {
    expect(siteOf('item.taobao.com')).toBe('taobao.com');
    expect(siteOf('www.bbc.co.uk')).toBe('bbc.co.uk');
    expect(siteOf('a.b.example.com.cn')).toBe('example.com.cn');
    expect(siteOf('localhost')).toBe('localhost');
    expect(siteOf('127.0.0.1')).toBe('127.0.0.1');
    expect(siteOf('EXAMPLE.com.')).toBe('example.com');
  });

  it('extracts hosts only from web URLs', () => {
    expect(hostOfUrl('https://cart.jd.com/x?y')).toBe('cart.jd.com');
    expect(hostOfUrl('about:blank')).toBeNull();
    expect(hostOfUrl('chrome://settings')).toBeNull();
    expect(hostOfUrl(undefined)).toBeNull();
  });

  it('honours site groups', () => {
    expect(sameSite('detail.tmall.com', 's.taobao.com')).toBe(false);
    expect(sameSite('detail.tmall.com', 's.taobao.com', [['taobao.com', 'tmall.com']])).toBe(true);
    expect(sameSite('a.example.com', 'b.example.com')).toBe(true);
  });
});

describe('sensitivity', () => {
  const p = DEFAULT_POLICY.confirm;
  const click = (names: string[], url = 'https://shop.example.com/item/1') =>
    assessSensitivity(p, { action: 'click', url, names });

  it('flags commit buttons in Chinese and English', () => {
    for (const n of ['提交订单', '立即支付', '确认付款', '立即购买', '确认收货', '支付 ¥99.00', '付款', 'Place your order', 'Pay now', 'Buy Now']) {
      expect(click([n]).sensitive, n).toBe(true);
    }
  });

  it('does not flag ordinary buttons', () => {
    for (const n of ['加入购物车', '去结算', '支付方式', 'Add to cart', 'PayPal help', 'Payment methods', '搜索']) {
      expect(click([n]).sensitive, n).toBe(false);
    }
  });

  it('checks interactive ancestors too', () => {
    expect(click(['¥99', '立即支付']).sensitive).toBe(true);
  });

  it('treats payment pages as sensitive for every action', () => {
    for (const url of ['https://cashier.alipay.com/standard/x', 'https://pay.jd.com/', 'https://www.paypal.com/checkoutnow', 'https://shop.example.com/order/pay?id=1']) {
      expect(assessSensitivity(p, { action: 'key', url, names: [] }).sensitive, url).toBe(true);
    }
    expect(assessSensitivity(p, { action: 'key', url: 'https://www.example.com/payment-faq', names: [] }).sensitive).toBe(false);
  });

  it('flags typing into password fields', () => {
    expect(assessSensitivity(p, { action: 'type', url: 'https://x.com/', names: ['Password'], isPassword: true }).sensitive).toBe(true);
    expect(assessSensitivity(p, { action: 'type', url: 'https://x.com/', names: ['Search'], isPassword: false }).sensitive).toBe(false);
  });

  it('can be disabled', () => {
    const off = mergePolicy({ confirm: { enabled: false } });
    expect(assessSensitivity(off.confirm, { action: 'click', url: 'https://pay.jd.com', names: ['立即支付'] }).sensitive).toBe(false);
  });

  it('rejects invalid regexes at load time', () => {
    expect(() => mergePolicy({ confirm: { actionPatterns: ['(unclosed'] } })).toThrow(/Invalid regex/);
    expect(() => mergePolicy({ conflict: { mode: 'nope' as 'pause' } })).toThrow(/mode/);
  });
});

describe('conflict', () => {
  const groups = [['taobao.com', 'tmall.com']];
  it('no conflict when the browser is not focused', () => {
    expect(conflictReason({ chromeFocused: false, hostname: 'item.taobao.com' }, ['s.taobao.com'], groups)).toBeNull();
  });
  it('conflict when the user focuses the agent window', () => {
    expect(conflictReason({ chromeFocused: true, isAgentWindow: true }, ['x.com'])).toMatch(/agent window/);
  });
  it('conflict when the user is on the same site or site group', () => {
    expect(conflictReason({ chromeFocused: true, hostname: 'cart.taobao.com' }, ['item.taobao.com'])).toMatch(/taobao\.com/);
    expect(conflictReason({ chromeFocused: true, hostname: 'detail.tmall.com' }, ['item.taobao.com'], groups)).toMatch(/tmall\.com/);
  });
  it('no conflict on a different site', () => {
    expect(conflictReason({ chromeFocused: true, hostname: 'github.com' }, ['item.taobao.com', null])).toBeNull();
  });
});
