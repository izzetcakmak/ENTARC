/**
 * x402 (v2) seller side: lets other agents pay ENTARC per call in USDC.
 *
 * Handshake:
 *   1. call without payment         -> 402 + PAYMENT-REQUIRED (base64 JSON: accepts[])
 *   2. retry with PAYMENT-SIGNATURE -> the buyer's signed EIP-3009 TransferWithAuthorization
 *   3. /verify, do the work, /settle -> 200 + PAYMENT-RESPONSE (base64 JSON: the receipt)
 *
 * The work runs between verify and settle on purpose: a buyer is charged only
 * for an answer that exists. Circle's Facilitator Service submits the transfer
 * and pays its gas, so this module never sends a transaction.
 *
 * Income goes to X402_PAY_TO, which should not be the agent's spending wallet.
 */

import { randomBytes } from 'crypto';
import { getAddress, keccak256, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const FACILITATOR = 'https://api.circle.com/v1/facilitator/x402';
const FACILITATOR_TIMEOUT_MS = 20_000;
/** How long a buyer's authorization should live; covers the analysis plus settlement. */
const MAX_TIMEOUT_S = 180;
/** Refuse an authorization that could expire while we are still working on it. */
const MIN_REMAINING_S = 75;

interface X402Network {
  name: string;
  chainId: number;
  usdc: string;
  /** USDC's EIP-712 domain on that chain: what the buyer signs against. */
  domain: { name: string; version: string };
}

export const X402_NETWORKS: Record<string, X402Network> = {
  'eip155:5042': { name: 'Arc', chainId: 5042, usdc: '0x3600000000000000000000000000000000000000', domain: { name: 'USDC', version: '2' } },
  'eip155:8453': { name: 'Base', chainId: 8453, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', domain: { name: 'USD Coin', version: '2' } },
  'eip155:5042002': { name: 'Arc Testnet', chainId: 5042002, usdc: '0x3600000000000000000000000000000000000000', domain: { name: 'USDC', version: '2' } },
};

export interface X402Config {
  ok: boolean;
  payTo: string;
  sellerKey: string;
  apiKey: string;
  networks: string[];
}

export function x402Config(): X402Config {
  const payTo = (process.env.X402_PAY_TO || '').trim();
  const sellerKey = (process.env.X402_SELLER_KEY || '').trim();
  const apiKey = (process.env.CIRCLE_API_KEY || '').trim();
  const networks = (process.env.X402_NETWORKS || 'eip155:5042,eip155:8453')
    .split(',')
    .map((s) => s.trim())
    .filter((n) => X402_NETWORKS[n]);
  const ok =
    /^0x[0-9a-fA-F]{40}$/.test(payTo) &&
    (/^0x[0-9a-fA-F]{64}$/.test(sellerKey) || Boolean(apiKey)) &&
    networks.length > 0;
  return { ok, payTo: ok ? getAddress(payTo.toLowerCase()) : payTo, sellerKey, apiKey, networks };
}

export interface PaidResource {
  /** Absolute URL of what is being bought. */
  url: string;
  description: string;
  /** Price in USDC 6-decimal units ("50000" = $0.05). */
  amount: string;
  /** x402 Bazaar discovery info: how to call the endpoint. */
  bazaar: Record<string, unknown>;
}

interface Requirement {
  scheme: 'exact';
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string; assetTransferMethod: 'eip3009' };
}

function accepts(cfg: X402Config, amount: string): Requirement[] {
  return cfg.networks.map((network) => {
    const n = X402_NETWORKS[network];
    return {
      scheme: 'exact',
      network,
      amount,
      asset: n.usdc,
      payTo: cfg.payTo,
      maxTimeoutSeconds: MAX_TIMEOUT_S,
      extra: { ...n.domain, assetTransferMethod: 'eip3009' },
    };
  });
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      // A paid answer, or a price quote, must never be served from a cache.
      'Cache-Control': 'no-store',
      'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
      ...headers,
    },
  });
}

function paymentRequired(cfg: X402Config, r: PaidResource, error?: string): Response {
  const body = {
    x402Version: 2,
    ...(error ? { error } : {}),
    resource: { url: r.url, description: r.description, mimeType: 'application/json' },
    accepts: accepts(cfg, r.amount),
    extensions: { bazaar: { info: r.bazaar } },
  };
  return json(402, body, { 'PAYMENT-REQUIRED': b64(body) });
}

/** Keyless facilitator auth: an EIP-712 proof, by the payTo key, over this exact request. */
async function sellerProof(cfg: X402Config, purpose: 'verify' | 'settle', body: string, network: string) {
  const account = privateKeyToAccount(cfg.sellerKey as Hex);
  if (account.address !== cfg.payTo) throw new Error('X402_SELLER_KEY does not control X402_PAY_TO');
  const nonce = `0x${randomBytes(32).toString('hex')}` as Hex;
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + 300;
  const signature = await account.signTypedData({
    domain: { name: 'Circle Facilitator Seller Request', version: '1', chainId: X402_NETWORKS[network].chainId },
    types: {
      SellerRequest: [
        { name: 'purpose', type: 'string' },
        { name: 'method', type: 'string' },
        { name: 'bodyHash', type: 'bytes32' },
        { name: 'network', type: 'string' },
        { name: 'payTo', type: 'address' },
        { name: 'nonce', type: 'bytes32' },
        { name: 'issuedAt', type: 'uint64' },
        { name: 'expiresAt', type: 'uint64' },
      ],
    },
    primaryType: 'SellerRequest',
    message: {
      purpose,
      method: 'POST',
      bodyHash: keccak256(toBytes(body)),
      network,
      payTo: cfg.payTo as Hex,
      nonce,
      issuedAt: BigInt(issuedAt),
      expiresAt: BigInt(expiresAt),
    },
  });
  return Buffer.from(
    JSON.stringify({ version: 1, signature, network, payTo: cfg.payTo, nonce, issuedAt, expiresAt }),
  ).toString('base64url');
}

async function facilitator(cfg: X402Config, purpose: 'verify' | 'settle', body: string, network: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (cfg.sellerKey) headers['Facilitator-Seller-Proof'] = await sellerProof(cfg, purpose, body, network);
  else headers.Authorization = `Bearer ${cfg.apiKey}`;
  const res = await fetch(`${FACILITATOR}/${purpose}`, {
    method: 'POST',
    headers,
    body,
    cache: 'no-store',
    signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
}

const toBig = (x: unknown): bigint | null => {
  try {
    return BigInt(x as string);
  } catch {
    return null;
  }
};

/**
 * Authorizations this process has taken on. The facilitator's /verify refuses one
 * that is already spent on chain; this covers the window before it is spent.
 * `result` is kept only when settlement is pending, so the buyer's retry of the
 * same authorization gets the answer it paid for instead of a second analysis.
 */
const taken = new Map<string, { at: number; result?: unknown }>();
function prune() {
  const cutoff = Date.now() - 3_600_000;
  taken.forEach((v, k) => {
    if (v.at < cutoff) taken.delete(k);
  });
}

/** Thrown by the work function for a bad request: answered as is, never charged. */
export class NotCharged extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Sell the result of `work` for `resource.amount`. */
export async function sell(headers: Headers, resource: PaidResource, work: () => Promise<unknown>): Promise<Response> {
  const cfg = x402Config();
  if (!cfg.ok) return json(503, { error: 'The paid API is not configured yet; nothing was charged.' });

  const refuse = (why?: string) => paymentRequired(cfg, resource, why);
  const header = headers.get('payment-signature') || headers.get('x-payment');
  if (!header) return refuse();

  let payment: any;
  try {
    payment = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  } catch {
    return refuse('PAYMENT-SIGNATURE is not base64 JSON');
  }
  const accepted = payment?.accepted;
  const auth = payment?.payload?.authorization;
  const signature = payment?.payload?.signature;
  const same = (a: unknown, b: string) => String(a ?? '').toLowerCase() === b.toLowerCase();
  const ours = accepts(cfg, resource.amount).find(
    (a) =>
      accepted?.scheme === a.scheme &&
      accepted?.network === a.network &&
      same(accepted?.asset, a.asset) &&
      same(accepted?.payTo, a.payTo),
  );
  if (payment?.x402Version !== 2 || !ours) return refuse('payment does not match an accepted option');
  if (!auth || !signature) return refuse('payload.signature and payload.authorization required');

  const now = BigInt(Math.floor(Date.now() / 1000));
  const value = toBig(auth.value);
  const validBefore = toBig(auth.validBefore);
  const validAfter = toBig(auth.validAfter ?? '0');
  // `exact` means exact: less is underpaid, more would overcharge the buyer.
  if (value === null || value !== BigInt(resource.amount)) return refuse(`authorization value must be ${resource.amount}`);
  if (!same(auth.to, cfg.payTo)) return refuse('authorization.to is not payTo');
  if (validAfter === null || validAfter > now) return refuse('authorization not yet valid');
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(auth.nonce ?? ''))) return refuse('authorization.nonce must be bytes32');

  prune();
  const key = `${ours.network}:${String(auth.from).toLowerCase()}:${String(auth.nonce).toLowerCase()}:${signature}`;
  const earlier = taken.get(key);
  const pending = earlier?.result !== undefined;
  if (earlier && !pending) return refuse('authorization already used');
  if (!pending && (validBefore === null || validBefore < now + BigInt(MIN_REMAINING_S)))
    return refuse(`authorization expired or expires too soon; allow ${MAX_TIMEOUT_S} seconds`);

  const facilitatorBody = JSON.stringify({
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: resource.url, description: resource.description, mimeType: 'application/json' },
      accepted: ours,
      payload: { signature, authorization: auth },
      extensions: payment.extensions || {},
    },
    paymentRequirements: ours,
  });

  let result = earlier?.result;
  taken.set(key, { at: Date.now() });

  if (!pending) {
    try {
      const v = await facilitator(cfg, 'verify', facilitatorBody, ours.network);
      if (v.status !== 200 || v.body.isValid !== true) {
        taken.delete(key);
        if (v.status === 401 || v.status === 403 || v.status >= 500) {
          console.error('x402: verify failed:', v.status, JSON.stringify(v.body).slice(0, 300));
          return json(503, { error: 'Payment service unavailable; nothing was charged.' });
        }
        return refuse(`payment refused: ${v.body.invalidReason || v.body.message || `HTTP ${v.status}`}`);
      }
    } catch (e: any) {
      taken.delete(key);
      console.error('x402: verify error:', e?.message ?? e);
      return json(503, { error: 'Payment service unavailable; nothing was charged.' });
    }

    try {
      result = await work();
    } catch (e: any) {
      taken.delete(key);
      if (e instanceof NotCharged) return json(e.status, { error: e.message, charged: false });
      console.error('x402: work failed:', e?.message ?? e);
      return json(502, { error: 'The analysis failed; nothing was charged. Retry with the same authorization.', charged: false });
    }
  }

  const keep = () => taken.set(key, { at: Date.now(), result });
  let s: Awaited<ReturnType<typeof facilitator>>;
  try {
    s = await facilitator(cfg, 'settle', facilitatorBody, ours.network);
  } catch (e: any) {
    // The outcome is unknown: keep the answer for the buyer's retry of this authorization.
    keep();
    console.error('x402: settle error:', e?.message ?? e);
    return json(503, { error: 'Settlement did not answer in time. Retry with the same authorization; do not sign a new one.' });
  }
  if (s.status === 200 && s.body.success === true) {
    const { transaction, network, payer, amount } = s.body;
    return json(200, result, { 'PAYMENT-RESPONSE': b64({ success: true, transaction, network, payer, amount }) });
  }
  if (s.status === 200 && s.body.errorReason === 'settlement_pending') {
    keep();
    return refuse('settlement pending: retry this exact authorization shortly, do not sign a new one');
  }
  taken.delete(key);
  console.error('x402: settle refused:', s.status, JSON.stringify(s.body).slice(0, 300));
  return refuse(`payment refused: ${s.body.errorReason || s.body.message || `HTTP ${s.status}`}`);
}
