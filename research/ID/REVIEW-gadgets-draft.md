# Review: Indonesia gadgets draft (2026-12-16)

`products-ID-gadgets-draft.csv` is a **research draft, not TikTok data**. Every price comes from a public Indonesian review or retailer page, quoted below exactly as printed. Every row is tagged `third_party_estimate` and the **Gadgets and Technology** niche. Nothing has been imported.

## Why these three categories

Indonesian sources agree that TWS earbuds, power banks, chargers and phone accessories lead TikTok Shop's gadget sales, and that Xiaomi is the most-cited brand. None of these rankings come from TikTok; they are third-party estimates (Kalodata, FastMoss, affiliate blogs):
- [Me Agency: niches in demand on TikTok Shop 2026](https://www.meagency.co.id/niche-yang-paling-banyak-dicari-di-tiktok/)
- [Involve Asia: best-selling TikTok Shop affiliate products in Indonesia 2026](https://involve.asia/id/blog/produk-affiliate-tiktok-shop-paling-laris-di-indonesia/)
- [FindNiche: top Phones & Electronics sellers in Indonesia](https://findniche.com/tiktok/top-sellers-phones-and-electronics-id)

**GaN chargers are left out.** No Indonesian page I could read printed a Rupiah price for them. Add them from the affiliate center if you want them.

## Evidence per row

| # | Product | Price used | Quoted from the source | Source (date shown on page) |
|---|---|---|---|---|
| 1 | Anker Soundcore A20i (A3948) | 189000 | "mulai Rp.189 ribu" | [ProductNation TWS](https://productnation.co/id/28167/tws-murah-terbaik-sobat-hape/) (updated 7 Aug 2026) |
| 2 | Lenovo LP40 TWS | 129000 | "mulai Rp.129 ribu" | same |
| 3 | QCY T1C | 249000 | "mulai Rp.249 ribu" | same |
| 4 | Baseus Encok WM01 | 169000 | "mulai Rp.169 ribu" | same |
| 5 | Anker PowerCore Slim A1245 10000mAh | 249000 | "mulai Rp.249 ribu" | [ProductNation power banks](https://productnation.co/id/tekno/gadget/909/merk-power-bank-terbaik-indonesia/) (updated 18 Aug 2026) |
| 6 | Baseus Adaman 20000mAh | 325000 | "mulai Rp.325 ribu" | same |
| 7 | Samsung 10000mAh 25W | 349000 | "mulai Rp.349 ribu" | same |
| 8 | Vivan VPB-F10S 10000mAh | 250000 | "mulai Rp.250 ribu" | same |
| 9 | Robot RT5800 5200mAh | 100000 | "mulai Rp.100 ribu" | same |
| 10 | Xiaomi Band 9 Active | 429000 | "Rp429.000" | [Erablue smartwatches](https://www.erablue.id/blog/rekomendasi-smartwatch-murah-1572553) (12 Nov 2026, "Harga Bulan November 2026") |
| 11 | Xiaomi Smart Band 9 | 519000 | "Rp519.000" (out of stock at Erablue) | same |
| 12 | Xiaomi Redmi Watch 5 Active | 599000 | "Rp599.000" | same |
| 13 | Lenovo Smartwatch S2 | 299000 | "Rp299.000" | same |
| 14 | Haylou Solar Pro LS18 | 399000 | "Rp399.000" | same |

The "mulai" figures are lowest starting prices, which are often below what a TikTok Shop listing charges. The ProductNation pages are about four months old.

Considered and left out:
- **Redmi Airdots Pro 3** (listed at "mulai Rp.108 ribu" with ANC): that price is implausibly low for a genuine Xiaomi product, which suggests a counterfeit listing.
- **Shopee's power bank list:** dated July 2025, too old.
- **Prices I couldn't confirm on the cited pages:** for example, a search summary said Rp199.000 for the Baseus Magnetic Mini, but the page says Rp389.000.

## Before you import

**The file can't be imported as it is.** The importer needs `external_product_id` or `product_url` on every row, and both are TikTok-only columns, so all 14 rows are rejected until you fill one of them. (Checked against the importer on 2026-12-17.) The `niche_id` belongs to the database on `kenia`, so import there, not into a local development database.

For each row, in the TikTok Shop affiliate center (ID):
1. **Find the product** and keep only those you can actually promote. Delete the rest.
2. **Fill in what only TikTok shows:**
   - `external_product_id`: the TikTok product ID
   - `seller_name`
   - `product_url`
   - `price`: the TikTok Shop price
   - `commission_rate`: a fraction, so 12% = `0.12`
   - `availability`, `rating`, `review_count`, and `sales_indicator` (e.g. "10rb+ terjual")
3. **For each row you corrected from TikTok,** change two cells:
   - `source_url`: the TikTok product page
   - `evidence_type`: `affiliate_center`
   - `observed_at` is optional; set it to when you checked, e.g. `2026-12-17T09:00:00+07:00`.
4. **Check the product itself:** prefer official brand stores, since counterfeit electronics are common. Make sure product claims (battery life, ANC) are backed by the listing. Unsupported claims are a compliance risk (`docs/COMPLIANCE-V1.md`).

Rows you leave as research estimates still import, but they score with lower confidence. Without `commission_rate`, a product can't reach the shortlist on earnings.

## Import

```sh
curl -X POST "https://kenia.tailf651f.ts.net/v1/imports?market=ID&kind=products&sourceName=gadgets-2026-12-17.csv" \
  -H "Authorization: Bearer $OWNER_KEY" -H "Idempotency-Key: import-ID-gadgets-2026-12-17" \
  -H "Content-Type: text/csv" --data-binary @products-ID-gadgets-draft.csv
```

The next 06:00 WF-01 run scores the imported products, and the discovery report on Telegram lists them.
