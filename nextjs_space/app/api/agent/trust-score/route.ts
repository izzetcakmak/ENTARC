export const dynamic = 'force-dynamic';
export const maxDuration = 120;

import { NextRequest } from 'next/server';
import { NotCharged, sell } from '@/lib/x402';
import { TRUST_SCORE_AMOUNT, TRUST_SCORE_DESCRIPTION, TRUST_SCORE_PATH, trustScore } from '@/lib/trust-score';

/** Paid over x402: no session, no account. See /openapi.json for the contract. */
export async function POST(request: NextRequest) {
  return sell(
    request.headers,
    {
      url: `https://entarc.xyz${TRUST_SCORE_PATH}`,
      description: TRUST_SCORE_DESCRIPTION,
      amount: TRUST_SCORE_AMOUNT,
      bazaar: {
        input: {
          type: 'http',
          method: 'POST',
          bodyType: 'json',
          body: {
            name: 'Example Protocol',
            description: 'What the project does, for whom, and how far along it is (40 characters or more).',
            githubUrl: 'https://github.com/owner/repo',
          },
        },
        output: { type: 'json' },
      },
    },
    async () => {
      const body = await request.json().catch(() => {
        throw new NotCharged(400, 'The request body must be JSON');
      });
      return trustScore(body);
    },
  );
}
