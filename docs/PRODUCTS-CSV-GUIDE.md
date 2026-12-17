# How to make a products CSV (step by step)

This guide is for someone who has never made a CSV file. At the end you will have a file the dashboard accepts, and your products will be in the app, ready to be scored.

**What a CSV is:** a spreadsheet saved as plain text. Each line is one product, and commas separate the columns. You build it in Google Sheets like any spreadsheet; Sheets writes the commas for you when you download it.

**Time needed:** about 30 minutes the first time, then a few minutes per product.

---

## What you need

- A Google account, for Google Sheets (free). Excel works too, but read the warning in Step 5.
- Access to the products you want to promote, in the TikTok Shop app or the affiliate center in your browser.
- The template file: `docs/templates/products-template.csv` in this project. It has the right column names and one example row.

---

## Step 1: Open the template in Google Sheets

1. Go to **sheets.google.com** and click **Blank spreadsheet**.
2. Click **File → Import → Upload**, and choose `products-template.csv`.
3. When it asks, choose **Replace current sheet**, then click **Import data**.
4. Row 1 now holds the column names. **Never change or delete row 1**; the app finds each column by its name.
5. Row 2 is an example. Read it to see what goes where, then **delete it** before you download (Step 5).

Tip: click **View → Freeze → 1 row**, so the column names stay visible while you scroll.

---

## Step 2: Learn what each column means

Every row needs **4 things**: a `title`, a `source_url`, an `observed_at` date, and **either** an `external_product_id` **or** a `product_url`. Everything else is optional, but **more facts mean a better score**. The scoring only counts what you fill in; a blank never helps a product.

| Column | Required? | What to put | Example |
|---|---|---|---|
| `external_product_id` | One of these two | The product's ID in TikTok Shop | `1729384756102938475` |
| `product_url` | One of these two | The product's link, starting with `https://` | `https://shop.tiktok.com/...` |
| `title` | **Yes** | The product name | `Anker Soundcore A20i TWS` |
| `seller_name` | No | The shop's name | `Anker Official Store` |
| `currency` | No | `IDR` for Indonesia, `USD` for the US. Leave it blank and the market's currency is used. | `IDR` |
| `price` | No, but scored | The price as a **plain number**: no `Rp`, no dots or commas between thousands | `189000` |
| `commission_rate` | No, but scored | Your commission as a **fraction**: 12% is `0.12`, 8.5% is `0.085` | `0.12` |
| `availability` | No | One of: `available`, `limited`, `unavailable`, `discontinued`, `unknown` | `available` |
| `rating` | No, but scored | Star rating, a number from 0 to 5. Use a dot for decimals. | `4.8` |
| `review_count` | No, but scored | The number of reviews, as a **whole number** | `1250` |
| `sales_indicator` | No | Any sales text the listing shows, copied as-is | `10rb+ terjual` |
| `source_url` | **Yes** | The page where **you** saw these facts, starting with `https://` | Same as `product_url`, usually |
| `evidence_type` | No | Where the facts came from (see below). Blank means `owner_export`. | `affiliate_center` |
| `observed_at` | **Yes** | When you checked, as date, time and time zone | `2026-12-17T09:00:00+07:00` |
| `niche_id` | No | Which niche the product belongs to (see the list below) | `e9f79ff8-...` |

### The two IDs: which one to use

- **If you can find the product ID** (a long number, often visible in the product's link), put it in `external_product_id`.
- **If you can't**, leave `external_product_id` empty and paste the product's full link into `product_url`. The app accepts either.
- Always use the same one for the same product. If the same product comes in once with its ID and once with only its link, the app will see two separate products.

### `evidence_type`: say honestly where the numbers came from

| Value | Use it when |
|---|---|
| `affiliate_center` | You copied the facts from the TikTok Shop affiliate center |
| `owner_export` | You copied them from the TikTok Shop app or listing yourself (this is the default) |
| `third_party_estimate` | They came from a blog, ranking site or research tool, not from TikTok |

The dashboard labels `third_party_estimate` as an **estimate** and the others as **recorded**, so you can always tell guesses from checked facts.

### `niche_id`: copy the code for the niche

| Niche | `niche_id` |
|---|---|
| Gadgets and Technology | `e9f79ff8-02e7-44d0-a66d-8669ba60127f` |
| Beauty and Personal Care | `55cf2c3c-03f7-4c6d-ae1a-41d54d46cabe` |
| Home and Kitchen | `1b2d86bc-b989-46b7-b4ac-3ae99d654379` |
| Fitness and Wellness | `683975e5-0fde-4870-8686-df7bea3f77d0` |
| Parenting and Kids | `7df70965-a331-478d-bcd8-26e1bada6ca3` |
| Travel and Lifestyle | `14ad21bf-875e-42e1-9c67-39455ce8f1be` |

These codes belong to the database on `kenia` (checked 2026-12-17). Copy them exactly. A product without a niche is still imported, but the campaign planner only suggests products that have one.

---

## Step 3: Collect the facts for one product

Do one product completely before starting the next. For each product you want to promote:

1. **Open the product** in TikTok Shop or the affiliate center.
2. **Copy its link:** use the share or copy-link button, or the browser's address bar. Paste it into `product_url`, and also into `source_url`.
3. **Copy the name** into `title`.
4. **Write the price** as a plain number. `Rp189.000` becomes `189000`, and `$19.99` becomes `19.99`.
5. **Write the commission** shown for affiliates as a fraction. `12%` becomes `0.12`.
6. **Write the rating and review count** shown on the listing. `4,8` becomes `4.8`, and `1,2rb ulasan` becomes `1200`.
7. **Copy the sales text** as you see it (`10rb+ terjual`) into `sales_indicator`.
8. **Write the time you checked** into `observed_at` (Step 4 shows the format).
9. **Pick the niche code** from the table above.

**Only write what you can see on the listing.** If a number isn't shown, leave the cell **empty**. Don't write 0 and don't guess. An empty cell is treated as unknown, which is honest; a 0 or a guess would be scored as if it were a fact.

---

## Step 4: Get the formats exactly right

These cause most rejected rows.

**Numbers**
- `price`: digits only, with at most 2 decimals after a dot. ✅ `189000`, `19.99`. ❌ `Rp189.000`, `189.000`, `189,000`, `19,99`.
- `commission_rate`: between 0 and 1. ✅ `0.12`. ❌ `12`, `12%`.
- `rating`: between 0 and 5, with a dot. ✅ `4.8`. ❌ `4,8`.
- `review_count`: a whole number. ✅ `1200`. ❌ `1,2rb`, `1.2k`.

**Links** must start with `https://` (or `http://`).

**The date and time (`observed_at`)** must look exactly like this: `2026-12-17T09:00:00+07:00`
- `2026-12-17` is the date: year, month, day.
- `T` separates the date from the time.
- `09:00:00` is the time, in 24-hour format.
- `+07:00` is the time zone: **WIB is +07:00**, WITA +08:00, WIT +09:00.

**Stop Google Sheets changing your values.** Select the whole sheet (click the box above row 1, left of column A), then **Format → Number → Plain text**, and type your data after that. Without this, Sheets may turn your dates and long product IDs into other formats.

---

## Step 5: Download the file as CSV

1. Delete the example row (row 2) if it's still there.
2. Click **File → Download → Comma Separated Values (.csv)**.
3. The file lands in your Downloads folder. Rename it so you can recognise it later, e.g. `products-ID-gadgets-2026-12-17.csv`.

**Using Excel instead?** Excel on a computer set to Indonesian often saves with **semicolons** instead of commas, and the app only accepts commas. Save with **File → Save As → "CSV UTF-8 (Comma delimited)"**, then open the file in a text editor (Notepad or TextEdit). The values should be separated by commas (`,`), not semicolons (`;`). If they're semicolons, use Google Sheets instead.

**Limits:** at most 5,000 rows per file, and one market per file (Indonesian products and US products go in separate files).

---

## Step 6: Import the file in the dashboard

1. Log in at **https://kenia.tailf651f.ts.net/** as the owner. Only the owner can import.
2. Click **Products**, then **Import products**.
3. **Market:** choose `ID` for Indonesia or `US` for the US.
4. **Source name:** type where the data came from, e.g. `affiliate-center-2026-12-17.csv`. It is kept with every product as evidence.
5. **CSV file:** click the file button and choose your file. The box below fills with its contents. Look at it quickly: the first line should be the column names.
6. Click **Import products**.

---

## Step 7: Read the result and fix rejected rows

The result page shows how many rows were **imported** and lists every **rejected** row, with its row number and the reason. Row 1 is the first product (the row after the column names).

| The reason mentions | What's wrong | Fix |
|---|---|---|
| `externalProductId or productUrl is required` | Both ID columns are empty | Fill in the product ID or its link |
| `price` … `plain decimal` | `Rp`, dots or commas in the price | Write only digits, e.g. `189000` |
| `commissionRate` | The commission is above 1 or has `%` | Write `0.12`, not `12%` |
| `rating` | Above 5, or written with a comma | Write `4.8` |
| `reviewCount` | Not a whole number | Write `1200`, not `1,2rb` |
| `observedAt` | The date format is wrong | Use `2026-12-17T09:00:00+07:00` |
| `sourceUrl` / `productUrl` | Not a full link | It must start with `https://` |
| `nicheId` | The niche code is wrong | Copy it again from the table in Step 2 |
| `title` | The title is empty | Fill in the product name |

Fix the rows in Google Sheets, download again, and import the new file. Rows that were already imported are not duplicated.

**Importing the exact same file twice does nothing**: the app recognises it and shows the earlier result. That's on purpose, to prevent double imports.

---

## Step 8: What happens next

- **Scoring:** the 06:00 WF-01 run scores new products, and the Telegram discovery report lists them. To see a score straight away, open the product and click **Score now**.
- **Confidence:** a score only uses what you filled in. Price, commission, rating, review count and availability each raise **confidence**.
- **Freshness:** facts older than 72 hours count for less. Re-check your best products every few days and import a new file with the new `observed_at` time. Each import is kept as history, so you can see how a price or commission changed.
- **After a product is in the app,** you can start a Creative Studio project for it from its page.

---

## Quick checklist before you import

- [ ] Row 1 is untouched, and the example row is deleted
- [ ] Every row has a `title`, a `source_url` and an `observed_at`, plus a product ID or a product link
- [ ] Prices are digits only, commissions are fractions (`0.12`), and ratings use a dot
- [ ] Facts you couldn't see are left **empty**, not 0
- [ ] `observed_at` looks like `2026-12-17T09:00:00+07:00`
- [ ] The file is comma-separated, holds one market, and has at most 5,000 rows
