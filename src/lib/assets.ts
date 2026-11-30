// The five wallets a customer can hold. Cash wallets are TRY and USD.
export type Asset = 'TRY' | 'USD' | 'XAU' | 'USDC' | 'BENJI';
export type SaveAsset = Exclude<Asset, 'TRY'>;

export interface AssetMeta {
  code: Asset;
  name: string;
  short: string;
  unit: string;       // label after the number
  decimals: number;   // display precision
  kind: 'cash' | 'metal' | 'token';
  blurb: string;
}

export const ASSETS: Record<Asset, AssetMeta> = {
  TRY: { code: 'TRY', name: 'Turkish lira', short: 'Lira', unit: '₺', decimals: 2, kind: 'cash', blurb: 'Your spending money. Automatic saves are paid from here.' },
  USD: { code: 'USD', name: 'US dollar', short: 'Dollars', unit: '$', decimals: 2, kind: 'cash', blurb: 'Cash dollars, held at the partner bank.' },
  XAU: { code: 'XAU', name: 'Gold', short: 'Gold', unit: 'g', decimals: 4, kind: 'metal', blurb: 'Physical gold, priced per gram at the live spot rate.' },
  USDC: { code: 'USDC', name: 'USD Coin on Stellar', short: 'USDC', unit: 'USDC', decimals: 2, kind: 'token', blurb: 'A dollar stablecoin issued by Circle, natively on the Stellar network. Each token is redeemable 1:1 for a dollar.' },
  BENJI: { code: 'BENJI', name: 'US Treasury fund (BENJI)', short: 'Treasury', unit: 'BENJI', decimals: 2, kind: 'token', blurb: 'Shares of the Franklin OnChain U.S. Government Money Fund, recorded on Stellar. The fund targets a stable $1.00 per share and invests in US government securities.' },
};

export const ALL_ASSETS: Asset[] = ['TRY', 'USD', 'XAU', 'USDC', 'BENJI'];
export const SAVE_ASSETS: SaveAsset[] = ['XAU', 'USD', 'USDC', 'BENJI'];
export const isAsset = (v: unknown): v is Asset => typeof v === 'string' && (ALL_ASSETS as string[]).includes(v);
export const isSaveAsset = (v: unknown): v is SaveAsset => typeof v === 'string' && (SAVE_ASSETS as string[]).includes(v);

/** Decimal places the ledger keeps for each asset: whole kuruş and cents for cash, 8 otherwise. */
export const LEDGER_DECIMALS: Record<Asset, number> = { TRY: 2, USD: 2, XAU: 8, USDC: 8, BENJI: 8 };
