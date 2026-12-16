-- 008: baseline compliance policies per market (PRD §9). Each policy is versioned, carries its
-- source and effective date, and is evaluated by packages/domain/src/compliance.ts.
-- Where a market's rule has not been researched the policy says so, and the engine returns
-- `review`, which blocks publication until a person decides.
BEGIN;

-- Patterns are regular expressions matched case-insensitively against every text field.
INSERT INTO compliance_policies (market_id, policy_key, version, rules, source_url, effective_from, reviewed_at)
SELECT m.id, 'claims', 'v1', r.rules::jsonb, r.source, DATE '2026-12-16', now()
  FROM markets m
  JOIN (VALUES
    ('US', 'https://www.ftc.gov/business-guidance/resources/ftcs-endorsement-guides-what-people-are-asking', '{
      "patterns": [
        {"pattern": "\\bguarantee(d|s)?\\b", "result": "fail", "reason": "guaranteed outcome claim"},
        {"pattern": "\\b100%\\s*(effective|safe|natural|organic)\\b", "result": "fail", "reason": "absolute claim"},
        {"pattern": "\\b(cures?|heals?|treats?|prevents?)\\b", "result": "fail", "reason": "health or medical claim"},
        {"pattern": "\\b(weight\\s*loss|clinically\\s+proven|doctor\\s+recommended)\\b", "result": "fail", "reason": "health or efficacy claim"},
        {"pattern": "\\b(only\\s+\\d+\\s+left|limited\\s+time|selling\\s+fast|almost\\s+sold\\s+out)\\b", "result": "fail", "reason": "scarcity or urgency claim"},
        {"pattern": "(#1\\b|\\bnumber\\s+one\\b|\\bbest\\b)", "result": "review", "reason": "superlative needs evidence"},
        {"pattern": "(\\b\\d+\\s*%\\s*off\\b|\\bdiscount\\b|\\bsale\\b)", "result": "review", "reason": "discount claim needs evidence"}
      ],
      "firstPerson": [
        "\\bI\\s+(tried|tested|use|used|bought|love|recommend)\\b",
        "\\bmy\\s+(favorite|favourite|experience|results?)\\b"
      ]
    }'),
    ('ID', '', '{
      "patterns": [
        {"pattern": "\\b(dijamin|garansi\\s+hasil)\\b", "result": "fail", "reason": "klaim hasil dijamin"},
        {"pattern": "\\b100%\\s*(ampuh|aman|alami|organik)\\b", "result": "fail", "reason": "klaim absolut"},
        {"pattern": "\\b(menyembuhkan|mengobati|mencegah)\\b", "result": "fail", "reason": "klaim kesehatan atau medis"},
        {"pattern": "\\b(turun\\s+berat\\s+badan|terbukti\\s+klinis|direkomendasikan\\s+dokter)\\b", "result": "fail", "reason": "klaim kesehatan atau khasiat"},
        {"pattern": "\\b(stok\\s+terbatas|tinggal\\s+\\d+|cepat\\s+habis|hampir\\s+habis)\\b", "result": "fail", "reason": "klaim kelangkaan atau urgensi"},
        {"pattern": "(\\bterbaik\\b|\\bnomor\\s*1\\b|#1\\b)", "result": "review", "reason": "superlatif perlu bukti"},
        {"pattern": "(\\b\\d+\\s*%\\b|\\bdiskon\\b|\\bpotongan\\b|\\bpromo\\b)", "result": "review", "reason": "klaim diskon perlu bukti"}
      ],
      "firstPerson": [
        "\\b(saya|aku|gue|gw)\\s+(coba|pakai|pake|beli|suka|rekomendasikan|rekomen)\\b"
      ]
    }')
  ) AS r(code, source, rules) ON r.code = m.code;

-- Affiliate disclosure. US: the FTC Endorsement Guides require a clear disclosure. ID: not yet
-- researched (INTEGRATION-GAPS A-8), so every ID package is held for review.
INSERT INTO compliance_policies (market_id, policy_key, version, rules, source_url, effective_from, reviewed_at)
SELECT m.id, 'disclosure', 'v1', r.rules::jsonb, NULLIF(r.source, ''), DATE '2026-12-16', now()
  FROM markets m
  JOIN (VALUES
    ('US', 'https://www.ftc.gov/business-guidance/resources/ftcs-endorsement-guides-what-people-are-asking',
     '{"status": "researched", "requiredAny": ["#ad", "#sponsored", "affiliate link", "commission"], "fields": ["caption", "onScreenText"]}'),
    ('ID', '', '{"status": "unresearched", "note": "Affiliate disclosure obligations in Indonesia have not been researched; a person must review every package."}')
  ) AS r(code, source, rules) ON r.code = m.code;

-- Promotional text the app burns into a video. TikTok asks apps not to superimpose promotional
-- text or links (Content Sharing Guidelines); whether our cards count is unresolved, so: review.
INSERT INTO compliance_policies (market_id, policy_key, version, rules, source_url, effective_from, reviewed_at)
SELECT m.id, 'overlay', 'v1', r.rules::jsonb, 'https://developers.tiktok.com/docs/en/content-sharing-guidelines', DATE '2026-12-16', now()
  FROM markets m
  JOIN (VALUES
    ('US', '{"result": "review", "patterns": ["\\blink\\s+in\\s+bio\\b", "\\b(shop|buy|order)\\s+now\\b", "https?://", "\\bwww\\."]}'),
    ('ID', '{"result": "review", "patterns": ["\\blink\\s+di\\s+bio\\b", "\\b(beli|pesan|checkout)\\s+sekarang\\b", "\\b(cek|klik)\\s+(keranjang|link)\\b", "https?://", "\\bwww\\."]}')
  ) AS r(code, rules) ON r.code = m.code;

-- Product and media rules, the same in both markets.
INSERT INTO compliance_policies (market_id, policy_key, version, rules, source_url, effective_from, reviewed_at)
SELECT m.id, p.key, 'v1', p.rules::jsonb, p.source, DATE '2026-12-16', now()
  FROM markets m
 CROSS JOIN (VALUES
    ('products', '', '{"ineligibleResult": "fail", "restrictedNicheResult": "fail", "elevatedNicheResult": "review"}'),
    ('media', 'https://support.tiktok.com/en/using-tiktok/creating-videos/ai-generated-content',
     '{"allowedRights": ["owned", "licensed", "generated"], "syntheticRequiresAiLabel": true}')
  ) AS p(key, source, rules);

UPDATE compliance_policies SET source_url = NULL WHERE source_url = '';

-- A check records every policy it applied (e.g. "claims@v1,disclosure@v1,…"); 40 chars is too short.
ALTER TABLE compliance_checks ALTER COLUMN policy_version TYPE TEXT;

COMMIT;
