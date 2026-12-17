/**
 * User-tunable policy. Lives under "policy" in ~/.sidelane/config.json.
 * Every field is optional there; missing fields fall back to DEFAULT_POLICY.
 */

export interface ConflictPolicy {
  /**
   * What to do when the human is active on the same site (or inside the agent window):
   * - pause: wait up to `waitMs` for the human to leave, then fail the action
   * - warn:  perform the action but add a warning to the result
   * - ignore: do nothing special
   */
  mode: 'pause' | 'warn' | 'ignore';
  waitMs: number;
  /** Sites that share one account system and should count as "the same site". */
  siteGroups: string[][];
}

export interface ConfirmPolicy {
  enabled: boolean;
  /** How long to wait for the human to answer a confirmation. */
  timeoutMs: number;
  /** Regex sources (case-insensitive) matched against the target element's accessible name. */
  actionPatterns: string[];
  /** Regex sources (case-insensitive) matched against the page URL. On such pages EVERY action needs confirmation. */
  urlPatterns: string[];
  /** Require confirmation before typing into password fields. */
  confirmPasswordInput: boolean;
}

/**
 * The FINAL submission of a whole form/application ("投递简历", "提交申请"). Per-section
 * "保存 / 确定 / 提交" inside a form are not matched and need nothing.
 * mode "ask-user" (default): the user decides in the conversation - the agent may submit only with the
 * user's explicit words (passed as userInstruction); without them it must ask the user and wait.
 * mode "refuse": never (the user always submits personally).
 */
export interface ReservedPolicy {
  enabled: boolean;
  mode: 'ask-user' | 'refuse';
  /** Regex sources (case-insensitive) matched against the target element's name. */
  patterns: string[];
}

export interface Policy {
  conflict: ConflictPolicy;
  confirm: ConfirmPolicy;
  reserved: ReservedPolicy;
}

export const DEFAULT_POLICY: Policy = {
  conflict: {
    mode: 'pause',
    waitMs: 15_000,
    siteGroups: [
      ['taobao.com', 'tmall.com'],
      ['jd.com', 'jd.hk'],
    ],
  },
  confirm: {
    enabled: true,
    timeoutMs: 120_000,
    actionPatterns: [
      // Chinese
      '提交订单',
      '(立即|马上|确认|去)(支付|付款|购买|下单|转账)',
      '确认(订单|收货)',
      // a bare "支付"/"付款" button, optionally followed by an amount (not "支付方式")
      '^(支付|付款)\\s*([¥￥$]|\\d|$)',
      '注销(账号|账户)',
      // English
      '\\bpay\\b',
      '\\bplace (your )?order\\b',
      '\\bbuy now\\b',
      '\\bcomplete (purchase|order|payment)\\b',
      '\\bconfirm (payment|purchase|order)\\b',
      '\\bsubmit order\\b',
      '\\b(send money|transfer (money|funds))\\b',
      '\\bdelete (my )?account\\b',
    ],
    urlPatterns: [
      '^https?://([^/]*\\.)?(cashier|pay|payment)\\.',
      '^https?://([^/]*\\.)?(alipay|paypal)\\.com(/|$)',
      '^https?://[^/]+/([^?#]*/)?(cashier|payment|pay)(/|\\?|#|$)',
    ],
    confirmPasswordInput: true,
  },
  reserved: {
    enabled: true,
    mode: 'ask-user',
    patterns: [
      // Chinese: sending the whole application / resume / registration out
      '投递',
      '(提交|确认|正式)(简历|申请|报名|申报|应聘)',
      '(立即|确认|一键)(申请|报名|投递|应聘)',
      '(最终|正式)提交',
      '提交并(发送|投递|申请)',
      // English
      '\\b(submit|send) (my |your |the )?(application|resume|cv)\\b',
      '\\bapply now\\b',
      '\\bfinal submit\\b',
    ],
  },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };

export function mergePolicy(raw: DeepPartial<Policy> | undefined): Policy {
  const p: Policy = {
    conflict: { ...DEFAULT_POLICY.conflict, ...(raw?.conflict ?? {}) },
    confirm: { ...DEFAULT_POLICY.confirm, ...(raw?.confirm ?? {}) },
    reserved: { ...DEFAULT_POLICY.reserved, ...(raw?.reserved ?? {}) },
  };
  if (!['ask-user', 'refuse'].includes(p.reserved.mode)) {
    throw new Error(`policy.reserved.mode must be ask-user | refuse, got ${JSON.stringify(p.reserved.mode)}`);
  }
  if (!['pause', 'warn', 'ignore'].includes(p.conflict.mode)) {
    throw new Error(`policy.conflict.mode must be pause | warn | ignore, got ${JSON.stringify(p.conflict.mode)}`);
  }
  // Validate regexes early so a typo fails at startup, not mid-purchase.
  for (const src of [...p.confirm.actionPatterns, ...p.confirm.urlPatterns, ...p.reserved.patterns]) {
    try {
      new RegExp(src, 'i');
    } catch (e) {
      throw new Error(`Invalid regex in policy: ${src} (${(e as Error).message})`);
    }
  }
  return p;
}
