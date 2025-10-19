// server.js
// Run: node server.js
// Dev notes: This is a simple example. For production: use encrypted DB, HTTPS, auth, and proper error monitoring.

const express = require("express");
const bodyParser = require("body-parser");
const puppeteer = require("puppeteer");
const rateLimit = require("express-rate-limit");

const app = express();
app.use(bodyParser.json({ limit: "1mb" }));

// Basic rate limiter on endpoint to avoid accidental abuse
const limiter = rateLimit({
  windowMs: 30 * 1000, // 30 seconds
  max: 10, // max 10 requests per 30s per IP
});
app.use("/api/react", limiter);

// Helper: normalize cookies (accepts array of "name=value" or objects)
function parseCookiesInput(raw) {
  // raw may be an array of strings or an array of objects
  if (!Array.isArray(raw)) return [];
  return raw.map((c) => {
    if (typeof c === "string") {
      const idx = c.indexOf("=");
      if (idx === -1) return null;
      return { name: c.slice(0, idx).trim(), value: c.slice(idx + 1).trim(), domain: ".facebook.com" };
    } else if (typeof c === "object" && c.name && c.value) {
      return { name: c.name, value: c.value, domain: ".facebook.com" };
    } else {
      return null;
    }
  }).filter(Boolean);
}

// Helper: extract mobile-friendly post URL (m.facebook.com)
function toMobileUrl(url) {
  if (!url) return url;
  // Replace www.facebook.com or facebook.com with m.facebook.com
  return url.replace(/(https?:\/\/)?(www\.)?facebook\.com/, "https://m.facebook.com");
}

// Attempt to perform reaction for single account cookie
async function reactWithCookie(postUrl, reaction, cookieList, browser, opts = {}) {
  const page = await browser.newPage();
  page.setDefaultTimeout(30000);

  try {
    // set cookies
    for (const c of cookieList) {
      await page.setCookie(c);
    }

    const url = toMobileUrl(postUrl);
    await page.goto(url, { waitUntil: "networkidle2" });

    // WAIT a bit for JS to render
    await page.waitForTimeout(2000);

    // Depending on m.facebook structure, find reaction button -> open reaction picker -> click reaction
    // We try several strategies, fallback if one fails.
    // Map reaction to accessible label or emoji text
    const reactionMap = {
      LIKE: ["Like", "👍", "Like"],
      LOVE: ["Love", "❤️", "Love"],
      HAHA: ["Haha", "😂", "Haha"],
      WOW: ["Wow", "😮", "Wow"],
      SAD: ["Sad", "😢", "Sad"],
      ANGRY: ["Angry", "😡", "Angry"],
    };
    const labels = reactionMap[reaction] || [reaction];

    // Strategy A: click the "Like" / "React" control on mobile and then the reaction item
    // Find the main reaction control
    const mainSelectors = [
      'a[aria-label*="Like"]',                     // possible aria-label
      'a[aria-label*="React"]',
      'a[role="button"][href*="/reactions/picker/"]',
      'div[aria-label="React"]',
      'div._4arz a', // fallback
    ];

    let clickedMain = false;
    for (const sel of mainSelectors) {
      try {
        const el = await page.$(sel);
        if (el) {
          await el.click().catch(() => {});
          clickedMain = true;
          await page.waitForTimeout(600);
          break;
        }
      } catch (e) {
        // ignore
      }
    }

    // Strategy B: if main not found, try to directly click reaction button if visible (some mobile posts show buttons directly)
    if (!clickedMain) {
      const directSel = `a[aria-label*="${labels[0]}"], a[aria-label*="${labels[1]}"]`;
      try {
        const elDirect = await page.$(directSel);
        if (elDirect) {
          await elDirect.click().catch(() => {});
          await page.waitForTimeout(600);
          clickedMain = true;
        }
      } catch (e) {}
    }

    // Now look for a reaction choice element in the opened picker or directly on page - try multiple selectors and text matches
    const reactionSelectors = [
      'a[role="button"]', // generic
      'button[role="button"]',
      'span', // fallback: will search innerText
      'div[role="menuitem"]',
    ];

    let clickedReaction = false;
    for (const sel of reactionSelectors) {
      const els = await page.$$(sel);
      for (const el of els) {
        try {
          const txt = (await page.evaluate((e) => e.innerText || e.getAttribute('aria-label') || "", el)).trim();
          if (!txt) continue;
          for (const label of labels) {
            if (txt.toLowerCase().includes(label.toLowerCase()) || txt.includes(label)) {
              await el.click().catch(() => {});
              clickedReaction = true;
              break;
            }
          }
          if (clickedReaction) break;
        } catch (e) {}
      }
      if (clickedReaction) break;
    }

    // If still not clicked, attempt to click by image title attribute (some pickers have images)
    if (!clickedReaction) {
      // try to find elements that contain the emoji characters
      const emojiList = labels.filter(l => /[\u{1F300}-\u{1F6FF}]/u.test(l));
      if (emojiList.length) {
        for (const emoji of emojiList) {
          const node = await page.$x(`//*[contains(text(), "${emoji}")]`);
          if (node.length) {
            try { await node[0].click(); clickedReaction = true; break; } catch (e) {}
          }
        }
      }
    }

    // Final fallback: click first "Like" button (toggle)
    if (!clickedReaction) {
      const fallback = await page.$('a[aria-label*="Like"], button[title*="Like"]');
      if (fallback) {
        await fallback.click().catch(() => {});
        clickedReaction = true;
      }
    }

    // Give it some time to settle
    await page.waitForTimeout(1200);

    // Optionally: check for any notice or toast that indicates success
    // We'll consider success if we did click something
    await page.close();
    return { ok: clickedReaction, message: clickedReaction ? "Clicked reaction element" : "Could not locate reaction UI" };
  } catch (err) {
    try { await page.close(); } catch (e) {}
    return { ok: false, error: err.message || err.toString() };
  }
}

// POST /api/react
// Body: { cookies: [ "c_user=...; xs=...", ... ] OR [{name,value},...], postUrl, reaction, delayMs (optional), concurrency (optional) }
app.post("/api/react", async (req, res) => {
  const { cookies, postUrl, reaction = "LIKE", delayMs = 2000, concurrency = 1 } = req.body;
  if (!cookies || !Array.isArray(cookies) || cookies.length === 0) {
    return res.status(400).json({ error: "Provide cookies array (one cookie per account)" });
  }
  if (!postUrl) return res.status(400).json({ error: "Provide postUrl" });

  const parsedCookiesArray = cookies.map(parseCookiesInput);

  // Launch Puppeteer once and reuse the browser for all jobs (saves resources)
  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const results = [];
  // Simple concurrency queue: process N at a time
  const queue = parsedCookiesArray.slice(); // array of cookieLists
  const active = [];

  function startNext() {
    if (queue.length === 0) return Promise.resolve();
    const cookieList = queue.shift();
    const promise = (async () => {
      // Random jitter to be slightly less bot-like
      const jitter = Math.floor(Math.random() * 800);
      await new Promise(r => setTimeout(r, jitter));
      // try up to 2 attempts for each cookie
      let attempt = 0;
      let ok = false;
      let lastResult = null;
      while (attempt < 2 && !ok) {
        attempt++;
        lastResult = await reactWithCookie(postUrl, reaction, cookieList, browser);
        ok = lastResult.ok === true;
        if (!ok) {
          // small wait before retry
          await new Promise(r => setTimeout(r, 800 + Math.floor(Math.random() * 400)));
        }
      }
      results.push({ cookiePreview: cookieList.map(c=>c.name+'='+ (c.value?c.value.slice(0,8)+'...':'')).join('; '), result: lastResult });
      // wait delayMs before finishing slot to respect rate
      await new Promise(r => setTimeout(r, delayMs));
    })();
    active.push(promise);
    // when promise done, remove from active
    promise.finally(() => {
      const idx = active.indexOf(promise);
      if (idx >= 0) active.splice(idx, 1);
    });
    // spawn more if concurrency allows
    let p = Promise.resolve();
    if (active.length < concurrency && queue.length > 0) {
      p = startNext();
    }
    return p;
  }

  // initialize concurrency jobs
  const starters = [];
  for (let i = 0; i < Math.max(1, concurrency) && i < parsedCookiesArray.length; i++) {
    starters.push(startNext());
  }
  // wait until all active jobs complete
  await Promise.all(starters);
  // wait until all active finish
  await Promise.all(active);

  await browser.close();

  res.json({ summary: `Processed ${results.length} accounts`, results });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Multi-react server running on port ${PORT}`);
});