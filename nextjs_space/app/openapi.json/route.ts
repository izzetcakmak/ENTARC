export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { X402_NETWORKS, x402Config } from '@/lib/x402';
import { TRUST_SCORE_AMOUNT, TRUST_SCORE_DESCRIPTION, TRUST_SCORE_PATH } from '@/lib/trust-score';

/** The contract agents read to find, price and call ENTARC's paid API. */
export async function GET() {
  const cfg = x402Config();
  const price = (Number(TRUST_SCORE_AMOUNT) / 1e6).toFixed(6);
  const networkNames = cfg.networks.map((n) => X402_NETWORKS[n].name).join(' or ');
  const email = (process.env.CONTACT_EMAIL || '').trim();
  const list = (description: string) => ({ type: 'array', items: { type: 'string' }, description });
  const error = (description: string) => ({
    description,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  });

  return NextResponse.json({
    openapi: '3.1.0',
    info: {
      title: 'ENTARC agent API',
      version: '1.0.0',
      summary: 'Trust scores for early-stage crypto projects, paid per call in USDC over x402',
      description:
        'ENTARC is an autonomous venture agent on Arc. This API sells the due-diligence step its own agent runs before it funds a project.',
      'x-guidance':
        `Scores how trustworthy an early-stage crypto project looks, from 0 to 100. Call it before funding, listing or integrating a project you do not know. ` +
        `Input: POST ${TRUST_SCORE_PATH} with JSON holding name and description (40 characters or more); add githubUrl whenever you have it, because the repository is checked live and evidence outweighs claims. category, websiteUrl, fundingGoalUsdc and milestones are optional. ` +
        `Output: trustScore, riskLevel, summary, strengths, weaknesses, risks, the GitHub evidence used, and policy.passes, which says whether the score reaches the minimum ENTARC's own agent requires. ` +
        `Price: $${Number(price)} in USDC over x402 on ${networkNames}. You are charged only when a score is returned; invalid input and failed analyses are free. Allow up to 60 seconds. ` +
        `The website is not visited and on-chain data is not read. The result is an automated opinion, not investment advice.`,
      contact: { name: 'ENTARC', url: 'https://entarc.xyz', ...(email ? { email } : {}) },
      license: { name: 'MIT', url: 'https://github.com/izzetcakmak/ENTARC/blob/main/LICENSE' },
    },
    externalDocs: { description: 'How ENTARC works', url: 'https://entarc.xyz/how-it-works' },
    servers: [{ url: 'https://entarc.xyz' }],
    paths: {
      [TRUST_SCORE_PATH]: {
        post: {
          operationId: 'getTrustScore',
          summary: 'Trust score for a crypto project',
          description: TRUST_SCORE_DESCRIPTION,
          'x-payment-info': {
            price: { mode: 'fixed', currency: 'USDC', amount: price },
            protocols: [{ x402: {} }],
          },
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Project' } } },
          },
          responses: {
            '200': {
              description: 'The score. PAYMENT-RESPONSE carries the settlement receipt as base64 JSON.',
              headers: {
                'PAYMENT-RESPONSE': {
                  description: 'Base64 JSON: success, transaction, network, payer, amount',
                  schema: { type: 'string' },
                },
              },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/TrustScore' } } },
            },
            '400': error('Invalid input. Not charged.'),
            '402': {
              description: 'Payment required, or the payment was refused. The body is also in PAYMENT-REQUIRED as base64 JSON.',
              headers: {
                'PAYMENT-REQUIRED': { description: 'Base64 JSON of the payment options', schema: { type: 'string' } },
              },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/PaymentRequired' } } },
            },
            '502': error('The analysis failed. Not charged.'),
            '503': error('The payment service is unavailable.'),
          },
        },
      },
    },
    components: {
      schemas: {
        Project: {
          type: 'object',
          required: ['name', 'description'],
          properties: {
            name: { type: 'string', maxLength: 120, description: 'Project name' },
            description: { type: 'string', minLength: 40, maxLength: 6000, description: 'What the project does, for whom, and how far along it is' },
            category: { type: 'string', maxLength: 60, description: 'Sector, for example DeFi, infrastructure or gaming' },
            githubUrl: { type: 'string', maxLength: 200, description: 'Public repository as https://github.com/owner/repo; checked live' },
            websiteUrl: { type: 'string', format: 'uri', maxLength: 300, description: 'Project website; used as context, not visited' },
            fundingGoalUsdc: { type: 'number', minimum: 0, description: 'Amount the project is raising, in USDC' },
            milestones: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 500 }, description: 'Planned milestones, one sentence each' },
          },
        },
        TrustScore: {
          type: 'object',
          required: ['project', 'trustScore', 'riskLevel', 'summary', 'strengths', 'weaknesses', 'risks', 'policy', 'evidence', 'engine', 'generatedAt', 'disclaimer'],
          properties: {
            project: { type: 'string', description: 'The name you sent' },
            trustScore: { type: 'integer', minimum: 0, maximum: 100, description: '80+ exceptional, 60-79 good, 40-59 average, 20-39 weak, below 20 avoid' },
            riskLevel: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH'], description: 'Overall risk' },
            summary: { type: 'string', description: 'Two or three sentences explaining the score' },
            strengths: list('What supports the score'),
            weaknesses: list('What holds it back'),
            risks: list('What could go wrong'),
            policy: {
              type: 'object',
              description: "ENTARC's own funding rule applied to this score",
              properties: {
                minTrustScore: { type: 'number', description: 'Minimum score its agent requires before funding' },
                passes: { type: 'boolean', description: 'Whether this score reaches it' },
              },
            },
            evidence: { type: 'object', description: 'Public GitHub data the score relied on, or why it was not available' },
            engine: { type: 'string', description: 'Model that produced the assessment' },
            generatedAt: { type: 'string', format: 'date-time', description: 'When it was produced' },
            disclaimer: { type: 'string', description: 'Limits of the assessment' },
          },
        },
        PaymentRequired: {
          type: 'object',
          properties: {
            x402Version: { type: 'integer', const: 2, description: 'Protocol version' },
            error: { type: 'string', description: 'Why a submitted payment was refused' },
            resource: { type: 'object', description: 'What is being bought' },
            accepts: { type: 'array', items: { type: 'object' }, description: 'Payment options: scheme, network (CAIP-2), amount (6-decimal USDC units), asset, payTo' },
          },
        },
        Error: {
          type: 'object',
          properties: {
            error: { type: 'string', description: 'What went wrong' },
            charged: { type: 'boolean', description: 'False when no payment was taken' },
          },
        },
      },
    },
  });
}
