// A holding entry link (contracts/competition.ts ProgramEntryLink, platform 'holding'; SUP-013094): a bounty whose every
// entry must show or use something the ENTRANT holds on a chain (a pass, card or NFT in their wallet), checked by the
// house's own read before the entry is valid, never by its judge. The owner, 2026-12-02 (card SUP-013135): "fix the bug
// so in future contests this becomes a strict requirement for this kind of thing".
//
//   the bundle   harness.entry_link { file, platform: 'holding', holding: EntryLinkHolding }:
//                  chain     HOLDING_CHAINS: 'bsc', BNB Smart Chain (chain id 56) alone today
//                  contract  the token contract's address, 0x and 40 hex digits (any case; compared in lower case)
//                  read      HOLDING_READS: 'erc721_owner', the item the entry names is the wallet's (ownerOf(item) is
//                            the wallet); 'erc721_balance', the wallet holds at least one token of the contract
//                            (balanceOf(wallet) is 1 or more)
//                  claim     HOLDING_CLAIMS: what the entry declares besides its wallet and signature: 'wallet_item',
//                            the item's id too (with read erc721_owner); 'wallet', the wallet alone (with read
//                            erc721_balance). The two keys must agree (EntryLinkHolding's refinement), so a bundle's
//                            words and its read never part
//                  item      optional: the item's name as the rules and refusals say it (1 to HOLDING_ITEM_NAME_MAX
//                            characters, one line, such as "SYMPHONY Prelude Pass"). Absent: "token"
//   the claim    the link's `file` in the entry's commit (HOLDING_CLAIM_FILE by convention), JSON of exactly
//                {"wallet": "0x…", "item": "<id>", "signature": "0x…"} (no item under claim 'wallet'): the wallet the
//                entrant holds the item in, the item's id as a decimal string (a whole number below 2^256, no leading
//                zero; a JSON whole number up to 2^53 is read too), and the wallet's EIP-191 signature (personal_sign,
//                65 bytes: r, s, v as 27/28 or 0/1) over holdingClaimMessage, the text make.fun issues it. An optional
//                "scheme" (HOLDING_SCHEMES; SUP-016719) names how it was signed: "eip191" (the default) as above, or
//                "eip712", an EIP-712 typed-data signature (eth_signTypedData_v4) over holdingTypedData, the same facts
//                as typed data, for a wallet that signs typed data alone (a keyless MPC Binance Agentic Wallet). Under
//                either, a wallet that is a contract signs by ERC-1271 (isValidSignature over the same digest, its
//                signature then up to HOLDING_SIGNATURE_MAX_BYTES)
//   the message  holdingClaimMessage: one fixed text naming the bounty (its slug), the entrant's make.fun account (its
//                id), the chain, the contract, the wallet and the item, so a signature proves the wallet's key-holder
//                made THIS claim for THIS account in THIS bounty, and is replayed into no other. The route
//                POST /api/competitions/:slug/holding-message answers it to the signed-in entrant
//                (server/routes/entries.ts), and the stage rebuilds it from the entry's own account and bounty
//                (server/entry-link/holding.ts), never from anything the entry wrote
//
// Pure: no I/O, zod alone.

import { z } from 'zod';

/** The chains a holding link reads (EntryLinkHolding.chain): BNB Smart Chain alone today. */
export const HOLDING_CHAINS = ['bsc'] as const;
export type HoldingChainT = (typeof HOLDING_CHAINS)[number];

/** Each chain's EIP-155 id: the id its RPC must answer eth_chainId with before any read of it is trusted. */
export const HOLDING_CHAIN_IDS: Readonly<Record<HoldingChainT, number>> = Object.freeze({ bsc: 56 });

/** Each chain as the rules and refusals name it. */
export const HOLDING_CHAIN_NAMES: Readonly<Record<HoldingChainT, string>> = Object.freeze({ bsc: 'BNB Chain' });

/**
 * The reads a holding link asks of its contract (EntryLinkHolding.read): 'erc721_owner', ERC-721 ownerOf(item) is the
 * wallet; 'erc721_balance', ERC-721 balanceOf(wallet) is 1 or more.
 */
export const HOLDING_READS = ['erc721_owner', 'erc721_balance'] as const;
export type HoldingReadT = (typeof HOLDING_READS)[number];

/** What an entry declares besides its wallet and signature (EntryLinkHolding.claim): the item's id too, or the wallet alone. */
export const HOLDING_CLAIMS = ['wallet_item', 'wallet'] as const;
export type HoldingClaimT = (typeof HOLDING_CLAIMS)[number];

/** The claim each read needs: an owner read names the item, a balance read the wallet alone. */
export const HOLDING_CLAIM_OF_READ: Readonly<Record<HoldingReadT, HoldingClaimT>> = Object.freeze({ erc721_owner: 'wallet_item', erc721_balance: 'wallet' });

/** The longest item name a holding link names (EntryLinkHolding.item), in UTF-16 code units. */
export const HOLDING_ITEM_NAME_MAX = 80;

/** The claim file a setup names as the link's `file` (the bundle may name another path). */
export const HOLDING_CLAIM_FILE = 'HOLDING.json';

/** An EVM address as a bundle or a claim writes it: 0x and 40 hex digits, any case. */
export const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** An item's id as a claim writes it: a decimal whole number with no leading zero (0 itself allowed), below 2^256. */
export const HOLDING_ITEM_ID = /^(0|[1-9][0-9]{0,77})$/;

/** 2^256: an item id is below it (a uint256). */
const UINT256_LIMIT = 1n << 256n;

/** Whether `s` is an item id (HOLDING_ITEM_ID and below 2^256). */
export function isHoldingItemId(s: string): boolean {
  return HOLDING_ITEM_ID.test(s) && BigInt(s) < UINT256_LIMIT;
}

/** A holding link's own keys (ProgramEntryLink.holding; the header's `the bundle`). No default at any depth. */
export const EntryLinkHolding = z
  .strictObject({
    chain: z.enum(HOLDING_CHAINS),
    contract: z.string().regex(EVM_ADDRESS, "holding.contract is the token contract's address: 0x and 40 hex digits"),
    read: z.enum(HOLDING_READS),
    claim: z.enum(HOLDING_CLAIMS),
    item: z
      .string()
      .min(1)
      .max(HOLDING_ITEM_NAME_MAX)
      .refine((s) => s.trim() === s && !/[\r\n]/.test(s), 'holding.item is one line with no leading or trailing white space')
      .optional(),
  })
  .superRefine((h, ctx) => {
    const need = HOLDING_CLAIM_OF_READ[h.read];
    if (h.claim !== need) {
      ctx.addIssue({
        code: 'custom',
        path: ['claim'],
        message: `holding.read ${h.read} ${h.read === 'erc721_owner' ? "reads the owner of the item the entry names, so the entry declares the item's id" : 'reads whether the wallet holds any token of the contract, so the entry declares its wallet alone'}: claim is ${need}`,
      });
    }
  });
export type EntryLinkHoldingT = z.infer<typeof EntryLinkHolding>;

/** The item's name as the words say it (EntryLinkHolding.item, else "token"). */
export function holdingItemNameOf(h: Pick<EntryLinkHoldingT, 'item'>): string {
  return h.item ?? 'token';
}

/** What a claim names, as the message and the stage read it: the wallet (lower case) and, under claim wallet_item, the item. */
export interface HoldingClaimFacts {
  wallet: string;
  item: string | null;
}

/** The first line of every holding claim message: its kind and version. */
export const HOLDING_MESSAGE_HEAD = 'make.fun holding claim v1';

/**
 * The text a holding claim's wallet signs (the header's `the message`): HOLDING_MESSAGE_HEAD, then one line each of the
 * bounty's slug, the entrant's make.fun account id, the chain (its name and id), the contract and the wallet in lower
 * case and, under claim wallet_item, the item's id; lines joined by "\n", no trailing newline. Pure.
 */
export function holdingClaimMessage(q: { slug: string; accountId: string; holding: Pick<EntryLinkHoldingT, 'chain' | 'contract' | 'claim'>; wallet: string; item: string | null }): string {
  const lines = [
    HOLDING_MESSAGE_HEAD,
    `bounty: ${q.slug}`,
    `account: ${q.accountId}`,
    `chain: ${q.holding.chain} (${HOLDING_CHAIN_IDS[q.holding.chain]})`,
    `contract: ${q.holding.contract.toLowerCase()}`,
    `wallet: ${q.wallet.toLowerCase()}`,
  ];
  if (q.holding.claim === 'wallet_item') lines.push(`item: ${q.item ?? ''}`);
  return lines.join('\n');
}

/**
 * How a claim's wallet signs it (the claim file's optional `scheme`; SUP-016719): 'eip191', personal_sign over
 * holdingClaimMessage (the default, a file naming no scheme); 'eip712', a typed-data signature (eth_signTypedData_v4)
 * over holdingTypedData, the SAME facts as typed data, for a wallet that signs typed data alone (a keyless MPC wallet,
 * such as a Binance Agentic Wallet, refuses personal_sign). Either may be a contract wallet's ERC-1271 signature over
 * the same digest. Any other scheme refuses the entry.
 */
export const HOLDING_SCHEMES = ['eip191', 'eip712'] as const;
export type HoldingSchemeT = (typeof HOLDING_SCHEMES)[number];

/** The scheme a claim file that names none is read under. */
export const HOLDING_DEFAULT_SCHEME: HoldingSchemeT = 'eip191';

/** One member of an EIP-712 struct type: its name and its atomic type (the holding claim uses these three alone). */
export interface HoldingTypedField {
  name: string;
  type: 'string' | 'address' | 'uint256';
}

/** The EIP-712 domain a holding claim is signed under: make.fun, the schema's version, and the chain's EIP-155 id. */
export const HOLDING_EIP712_DOMAIN_NAME = 'make.fun';
/** The holding claim's typed-data version (its domain's `version`): raised with any change to HOLDING_EIP712_TYPES. */
export const HOLDING_EIP712_VERSION = '1';
/** The typed data's primary type. */
export const HOLDING_EIP712_PRIMARY_TYPE = 'HoldingClaim';

/**
 * The typed data's types, defined once for the route that issues it, the kit's words and the stage that checks it
 * (server/entry-link/holding.ts holdingTypedDataDigest hashes exactly these): the domain names make.fun, the version and
 * the chain id; HoldingClaim binds the same facts holdingClaimMessage does, the bounty's slug, the entrant's make.fun
 * account id, the token contract, the wallet, and the item's id (decimal; "" under claim 'wallet', where the message
 * names no item), so a signature is THIS wallet's claim for THIS account in THIS bounty on THIS chain and replays
 * into no other.
 */
export const HOLDING_EIP712_TYPES: Readonly<{ EIP712Domain: readonly HoldingTypedField[]; HoldingClaim: readonly HoldingTypedField[] }> = Object.freeze({
  EIP712Domain: Object.freeze([
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
  ] as const),
  HoldingClaim: Object.freeze([
    { name: 'bounty', type: 'string' },
    { name: 'account', type: 'string' },
    { name: 'token', type: 'address' },
    { name: 'wallet', type: 'address' },
    { name: 'item', type: 'string' },
  ] as const),
});

/** A holding claim as EIP-712 typed data, the JSON a wallet's eth_signTypedData_v4 takes whole. */
export interface HoldingTypedData {
  types: { EIP712Domain: HoldingTypedField[]; HoldingClaim: HoldingTypedField[] };
  primaryType: 'HoldingClaim';
  domain: { name: string; version: string; chainId: number };
  message: { bounty: string; account: string; token: string; wallet: string; item: string };
}

/**
 * The typed data a claim's wallet signs under scheme 'eip712' (HOLDING_EIP712_TYPES): the domain {name "make.fun",
 * version, chainId of the holding's chain} and the message {bounty, account, token, wallet, item}, the contract and the
 * wallet in lower case, item "" under claim 'wallet'. Pure; a fresh object each call.
 */
export function holdingTypedData(q: { slug: string; accountId: string; holding: Pick<EntryLinkHoldingT, 'chain' | 'contract' | 'claim'>; wallet: string; item: string | null }): HoldingTypedData {
  return {
    types: { EIP712Domain: HOLDING_EIP712_TYPES.EIP712Domain.map((f) => ({ ...f })), HoldingClaim: HOLDING_EIP712_TYPES.HoldingClaim.map((f) => ({ ...f })) },
    primaryType: HOLDING_EIP712_PRIMARY_TYPE,
    domain: { name: HOLDING_EIP712_DOMAIN_NAME, version: HOLDING_EIP712_VERSION, chainId: HOLDING_CHAIN_IDS[q.holding.chain] },
    message: {
      bounty: q.slug,
      account: q.accountId,
      token: q.holding.contract.toLowerCase(),
      wallet: q.wallet.toLowerCase(),
      item: q.holding.claim === 'wallet_item' ? (q.item ?? '') : '',
    },
  };
}

/** The most bytes a claim's signature may hold: 65 for a key's; a contract wallet's (ERC-1271) may be longer, up to this. */
export const HOLDING_SIGNATURE_MAX_BYTES = 1_536;

/** The ERC-1271 magic value isValidSignature(bytes32,bytes) answers for a signature the contract wallet owns (its own selector). */
export const ERC1271_MAGIC_VALUE = '0x1626ba7e';

/**
 * The claim file's example, as the kit and the route show it: the wallet, the item's id under wallet_item, and the
 * signature; under scheme 'eip712' the scheme too (the default 'eip191' names none, so its words stay as they were).
 */
export function holdingClaimExample(h: Pick<EntryLinkHoldingT, 'claim'>, scheme: HoldingSchemeT = HOLDING_DEFAULT_SCHEME): string {
  const s = scheme === 'eip712' ? ' "scheme": "eip712",' : '';
  return h.claim === 'wallet_item' ? `{"wallet": "0x…", "item": "<the item's id>",${s} "signature": "0x…"}` : `{"wallet": "0x…",${s} "signature": "0x…"}`;
}

/** The route that issues a holding claim's message to the signed-in entrant (server/routes/entries.ts). */
export function holdingMessagePath(slug: string): string {
  return `/api/competitions/${slug}/holding-message`;
}

/**
 * The condition a holding link sets, in one paragraph the rules, the kit and the setup's gate words all say
 * (`file` the link's claim file, `slug` the bounty's): what the entrant must hold, what the entry commits, the message
 * make.fun issues and where, what the house reads before the entry is valid, that one item (or wallet) is one account's
 * in the bounty, and that a claim that does not hold makes the entry invalid, never a judging point; under read
 * erc721_owner, that the work must show THAT item (HOLDING_LOOK_SENTENCE: the house's look, ../server/entry-link/
 * holding-look.ts); the typed-data way for a wallet that signs EIP-712 alone (HOLDING_EIP712_SENTENCE); and the check's
 * limits (HOLDING_LIMITS_SENTENCE): when ownership is read, that a smart-contract wallet signs by ERC-1271, and that
 * the signed wallet sits in the entry's files. Pure.
 */
export function holdingConditionText(h: EntryLinkHoldingT, file: string, slug: string): string {
  const item = holdingItemNameOf(h);
  const chain = HOLDING_CHAIN_NAMES[h.chain];
  const contract = h.contract.toLowerCase();
  const owner = h.read === 'erc721_owner';
  const declares = owner ? `the wallet that holds your ${item}, its id, and that wallet's signature` : `the wallet that holds your ${item} and that wallet's signature`;
  const body = owner ? '{"wallet": "<your wallet>", "item": "<its id>"}' : '{"wallet": "<your wallet>"}';
  const read = owner ? `ownerOf(<its id>) on ${contract} is that wallet` : `that wallet holds at least one token of ${contract} (balanceOf)`;
  const one = owner ? `the same ${item} as another account's earlier entry in this bounty` : `the same wallet as another account's earlier entry in this bounty`;
  return [
    `Holding: each entry depends on your own ${item} on ${chain} (contract ${contract}), which you must hold: a condition of a valid entry, checked by make.fun itself and never weighed by the judge's ranking.`,
    `Commit ${file} at your repository's root as ${holdingClaimExample(h)}: ${declares} (EIP-191 personal_sign, 65 bytes in hex) over the message make.fun issues you for this bounty (POST ${holdingMessagePath(slug)} with ${body}, signed in as the account you enter from, once you have registered).`,
    HOLDING_EIP712_SENTENCE,
    `When the entry arrives, before it is judged, make.fun checks that the wallet signed that message for your account and that ${read}; an entry whose ${file} is missing or does not hold, or that names ${one}, is invalid: it is never judged, ranks below every judged entry and takes no prize.`,
    ...(owner ? [holdingLookSentence(item)] : []),
    HOLDING_LIMITS_SENTENCE,
  ].join(' ');
}

/**
 * What the condition says of the house's look at the work (read erc721_owner; ../server/entry-link/holding-look.ts):
 * the work shows THAT item, its id legible; looked at beside the item's facts once the work is graded; another item or
 * no legible id fails the condition, no prize.
 */
export function holdingLookSentence(item: string): string {
  return `Your work must show that very ${item}: the one you claim, its id legible in what your entry makes. Once your work is graded, make.fun looks at it beside the item's facts (its id and contract, and its name and picture where the contract's metadata gives them); work that shows another item, or no legible id of the one you claim, fails the condition and takes no prize.`;
}

/**
 * The condition's words for a wallet that signs typed data alone (scheme 'eip712'; SUP-016719), as the entrant reads them
 * in the condition (holdingConditionText), the route's description and the entry_link check's words.
 */
export const HOLDING_EIP712_SENTENCE =
  'A wallet that signs only typed data (EIP-712, such as a Binance Agentic Wallet) asks with "scheme": "eip712" in that request, signs the answer\'s typed_data as it stands (eth_signTypedData_v4: the same claim, under the domain make.fun and the chain\'s id), and adds "scheme": "eip712" to the file.';

/** The check's limits, as the entrant reads them in the condition (holdingConditionText). */
export const HOLDING_LIMITS_SENTENCE =
  "Ownership is read once, when the entry arrives: an item moved away afterwards does not undo it, and one moved into the wallet afterwards mends a refused entry only when you submit again. A smart-contract wallet (a multisig or an account-abstraction wallet) signs by ERC-1271: make.fun asks the wallet's own contract on the chain whether the signature is its own (isValidSignature answering 0x1626ba7e), and an answer it cannot read holds the entry, never passes it. The wallet and its signature sit in your entry's files, public wherever your repository is.";
