#!/usr/bin/env node
// Builds every tile in the README. Needs Node 20+ and nothing else.
//
//   node bento/build.mjs                    redraw the tiles from the saved numbers
//   GITHUB_TOKEN=... node bento/build.mjs   fetch fresh numbers first, then redraw
//
// To change names, projects, links or the stack, edit bento/config.json.
// GitHub Actions runs this every night (.github/workflows/bento.yml).

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const assets = join(root, "assets");
const json = (file) => JSON.parse(readFileSync(join(here, file), "utf8"));

const config = json("config.json");
const fonts = json("glyphs.json"); // d = display, b = text, m = mono labels
const dataFile = join(here, "data.json");

const C = {
  ink: "#0B0B0B",
  paper: "#F5F4F0",
  white: "#FFFFFF",
  lime: "#D4FF3E",
  pink: "#FF4FB2",
  lavender: "#C9B3FF",
  orange: "#FF6A22",
  cobalt: "#3644FF",
  grey: "#8C8C86",
};
const onDark = new Set(["ink", "cobalt"]);
const inkOn = (color) => (onDark.has(color) ? C.paper : C.ink);
const LANGUAGE_COLORS = [C.lime, C.pink, C.lavender, C.orange, C.cobalt];
const HEAT = ["#14231A", "#0F5A2C", "#1E8A3E", "#2DB550", "#3DDC5C"];

// ---------------------------------------------------------------- numbers

async function fetchStats(token) {
  const query = `query($login: String!) {
    user(login: $login) {
      avatarUrl(size: 320)
      contributionsCollection {
        contributionCalendar {
          totalContributions
          weeks { contributionDays { date contributionCount contributionLevel } }
        }
      }
      repositories(first: 100, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
        totalCount
        nodes {
          name
          stargazerCount
          languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name } } }
        }
      }
    }
  }`;
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `bearer ${token}`, "content-type": "application/json", "user-agent": config.login },
    body: JSON.stringify({ query, variables: { login: config.login } }),
  });
  const body = await res.json();
  if (!res.ok || body.errors || !body.data?.user) {
    throw new Error(`GitHub said ${res.status}: ${JSON.stringify(body.errors ?? body.message)}`);
  }
  const { avatarUrl, contributionsCollection, repositories } = body.data.user;
  const calendar = contributionsCollection.contributionCalendar;
  const LEVELS = ["NONE", "FIRST_QUARTILE", "SECOND_QUARTILE", "THIRD_QUARTILE", "FOURTH_QUARTILE"];

  return {
    total: calendar.totalContributions,
    days: calendar.weeks.flatMap((w) =>
      w.contributionDays.map((d) => [d.date, d.contributionCount, LEVELS.indexOf(d.contributionLevel)]),
    ),
    stars: repositories.nodes.reduce((sum, repo) => sum + repo.stargazerCount, 0),
    repos: repositories.totalCount,
    languages: repositories.nodes.map((repo) => [repo.name, repo.languages.edges.map(({ size, node }) => [node.name, size])]),
    avatar: await fetchAvatar(avatarUrl),
  };
}

async function fetchAvatar(url) {
  try {
    const res = await fetch(url);
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok || !type.startsWith("image/")) return null;
    return `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}`;
  } catch {
    return null; // the hero falls back to a monogram
  }
}

function summarise({ total, days, stars, repos, languages, avatar }) {
  const date = (s) => new Date(`${s}T00:00:00Z`);
  const months = new Map();
  const weekdays = Array(7).fill(0);
  let run = 0;
  let streak = 0;
  for (const [day, count] of days) {
    const key = day.slice(0, 7);
    months.set(key, (months.get(key) ?? 0) + count);
    weekdays[date(day).getUTCDay()] += count;
    run = count ? run + 1 : 0;
    streak = Math.max(streak, run);
  }
  // A year of days touches 13 calendar months; the chart shows the latest 12.
  const year = [...months].slice(-12).map(([key, count]) => ({ date: date(`${key}-01`), count }));
  const best = year.reduce((a, b) => (b.count > a.count ? b : a));
  const name = (d, opts) => d.toLocaleDateString("en-US", { timeZone: "UTC", ...opts });

  const ranked = Object.entries(languageShares(languages)).sort((a, b) => b[1] - a[1]);
  const top = ranked.slice(0, 5).map(([lang, share], i) => ({ lang, share, color: LANGUAGE_COLORS[i] }));
  const rest = 1 - top.reduce((sum, l) => sum + l.share, 0);
  if (top.length && rest >= 0.005) top.push({ lang: "Other", share: rest, color: "#5A5A56" });

  return {
    total, days, stars, repos, avatar, streak,
    months: year.map((m) => ({ ...m, initial: name(m.date, { month: "narrow" }), best: m === best })),
    bestMonth: name(best.date, { month: "long" }),
    bestDay: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][weekdays.indexOf(Math.max(...weekdays))],
    languages: top,
  };
}

// Every repo counts equally. Going by raw bytes, one repo with bundled libraries drowns out all the others.
const FLUTTER_BOILERPLATE = new Set(["C++", "HTML"]);
function languageShares(repos) {
  const shares = {};
  let counted = 0;
  for (const [, langs] of repos) {
    const isFlutter = langs.some(([lang]) => lang === "Dart");
    const kept = langs.filter(([lang]) => !config.hideLanguages.includes(lang) && !(isFlutter && FLUTTER_BOILERPLATE.has(lang)));
    const bytes = kept.reduce((sum, [, size]) => sum + size, 0);
    if (!bytes) continue;
    counted += 1;
    for (const [lang, size] of kept) {
      const name = config.countAs[lang] ?? lang;
      shares[name] = (shares[name] ?? 0) + size / bytes;
    }
  }
  for (const lang in shares) shares[lang] /= counted;
  return shares;
}

// ---------------------------------------------------------------- drawing

const n = (v) => +v.toFixed(2);

/** Place each letter of `str`, with kerning. Widths ignore the blank space outside the first and last letter. */
function layout(f, str, size, track = 0) {
  const { g, k = {}, upm } = fonts[f];
  const chars = [...str].filter((ch) => g[ch] || (console.warn(`No "${ch}" in font ${f}, skipped`), false));
  let x = 0;
  const xs = chars.map((ch, i) => {
    if (i) x += k[chars[i - 1] + ch] ?? 0;
    const at = x;
    x += g[ch][0] + track * upm;
    return Math.round(at);
  });
  if (!chars.length) return { chars, xs, scale: size / upm, left: 0, width: 0 };
  const [first, last] = [g[chars[0]], g[chars.at(-1)]];
  const left = first[2];
  const right = xs.at(-1) + (last[3] || last[0]);
  return { chars, xs, scale: size / upm, left, width: ((right - left) * size) / upm };
}
const width = (f, str, size, track) => layout(f, str, size, track).width;
/** The largest size, up to `size`, at which `str` fits in `max`. */
const fit = (f, str, max, size, track) => Math.min(size, (size * max) / width(f, str, size, track));

class Canvas {
  constructor(w, h, alt) {
    Object.assign(this, { w, h, alt, parts: [], defs: new Map() });
  }
  add(...parts) {
    this.parts.push(...parts);
    return this;
  }
  text(f, str, x, y, size, { fill = C.ink, anchor = "start", track = 0, opacity, cls } = {}) {
    const t = layout(f, str, size, track);
    const x0 = x - t.left * t.scale - (anchor === "end" ? t.width : anchor === "middle" ? t.width / 2 : 0);
    const letters = t.chars.map((ch, i) => {
      const id = f + ch.codePointAt(0).toString(36);
      const d = fonts[f].g[ch][1];
      if (!d) return "";
      this.defs.set(id, `<path id="${id}" d="${d}"/>`);
      return `<use href="#${id}"${t.xs[i] ? ` x="${t.xs[i]}"` : ""}/>`;
    });
    const s = +t.scale.toFixed(5);
    this.add(
      `<g${cls ? ` class="${cls}"` : ""} fill="${fill}"${opacity ? ` opacity="${opacity}"` : ""} transform="translate(${n(x0)} ${n(y)}) scale(${s} -${s})">${letters.join("")}</g>`,
    );
    return t.width;
  }
  label(str, x, y, size, opts = {}) {
    return this.text("m", str.toUpperCase(), x, y, size, { track: 0.06, ...opts });
  }
  tile(x, y, w, h, color, r) {
    this.add(`<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="${r}" fill="${C[color]}"/>`);
    // Black and white tiles get a hairline so they still read as tiles on a page of the same shade.
    const line = { ink: "#FFF", white: "#000", paper: "#000" }[color];
    if (line) {
      this.add(
        `<rect x="${n(x + 0.5)}" y="${n(y + 0.5)}" width="${n(w - 1)}" height="${n(h - 1)}" rx="${r - 0.5}" fill="none" stroke="${line}" stroke-opacity=".13"/>`,
      );
    }
    return this;
  }
  /** A rounded tag, vertically centred on `cy`. Returns its width. */
  tag(str, x, cy, size, { fill = "none", color = C.ink, stroke, dot, pad = size * 0.95, h = size * 2.1 } = {}) {
    const dotW = dot ? size * 0.95 : 0;
    const w = width("m", str, size) + pad * 2 + dotW;
    this.add(
      `<rect x="${n(x + 0.75)}" y="${n(cy - h / 2 + 0.75)}" width="${n(w - 1.5)}" height="${n(h - 1.5)}" rx="${n(h / 2 - 0.75)}" fill="${fill}"${stroke ? ` stroke="${stroke}" stroke-width="1.5"` : ""}/>`,
    );
    if (dot) this.add(`<circle class="blink" cx="${n(x + pad + size * 0.2)}" cy="${n(cy)}" r="${n(size * 0.28)}" fill="${dot}"/>`);
    this.text("m", str, x + pad + dotW, cy + size * 0.36, size, { fill: color });
    return w;
  }
  /** Tags that wrap onto new lines of similar length. Returns the bottom edge. */
  tags(list, x, y, max, size, opts) {
    const gap = size * 0.5;
    const h = size * 2.1;
    const wrapTo = (limit) => {
      const rows = [];
      let used = Infinity;
      for (const item of list) {
        const w = width("m", item, size) + size * 1.9;
        if (used + gap + w > limit + 0.5) {
          rows.push([]);
          used = -gap;
        }
        rows.at(-1).push(item);
        used += gap + w;
      }
      return rows;
    };
    let limit = max;
    const count = wrapTo(max).length;
    while (limit > max * 0.5 && wrapTo(limit - 4).length === count) limit -= 4;
    wrapTo(limit).forEach((row, i) => {
      let cx = x;
      for (const item of row) cx += this.tag(item, cx, y + h / 2 + i * (h + gap), size, opts) + gap;
    });
    return y + count * (h + gap) - gap;
  }
  arrow(x, y, size, color, weight = 2.6) {
    const s = size / 2;
    return this.add(
      `<path d="M${n(x - s)} ${n(y + s)}L${n(x + s)} ${n(y - s)}M${n(x - s * 0.55)} ${n(y - s)}H${n(x + s)}V${n(y + s * 0.55)}" fill="none" stroke="${color}" stroke-width="${weight}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
  }
  sparkle(x, y, r, color, cls = "twinkle") {
    const q = n(r * 0.13);
    return this.add(
      `<path class="${cls}" d="M${n(x)} ${n(y - r)}Q${n(x + q)} ${n(y - q)} ${n(x + r)} ${n(y)}Q${n(x + q)} ${n(y + q)} ${n(x)} ${n(y + r)}Q${n(x - q)} ${n(y + q)} ${n(x - r)} ${n(y)}Q${n(x - q)} ${n(y - q)} ${n(x)} ${n(y - r)}Z" fill="${color}"/>`,
    );
  }
  toString() {
    const body = this.parts.join("\n");
    const motion = /class="/.test(body) ? `<style>${MOTION}</style>\n` : "";
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${this.w}" height="${n(this.h)}" viewBox="0 0 ${this.w} ${n(this.h)}" role="img" aria-label="${escape(this.alt)}">
${motion}<defs>${[...this.defs.values()].join("")}</defs>
${body}
</svg>
`;
  }
}

// One entrance when the image loads. Each tile rests in its finished state, so nothing depends on motion.
const MOTION = `@media (prefers-reduced-motion:no-preference){
.up,.pop,.twinkle{transform-box:fill-box;transform-origin:50% 50%}
.up{transform-origin:50% 100%;animation:up .8s cubic-bezier(.2,.8,.2,1) backwards}
.along{transform-box:fill-box;transform-origin:0 50%;animation:along .9s cubic-bezier(.2,.8,.2,1) .2s backwards}
.pop{animation:pop .45s cubic-bezier(.3,1.6,.5,1) backwards}
.fade{animation:fade .5s ease-out backwards}
.twinkle{animation:twinkle 4s ease-in-out infinite}
.blink{animation:blink 2s ease-in-out infinite}
}
@keyframes up{from{transform:scaleY(0)}}
@keyframes along{from{transform:scaleX(0)}}
@keyframes pop{from{transform:scale(0)}}
@keyframes fade{from{opacity:.12}}
@keyframes twinkle{50%{transform:scale(.72) rotate(45deg)}}
@keyframes blink{50%{opacity:.4}}`.replace(/\n/g, "");

const escape = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const delay = (ms) => `style="animation-delay:${Math.round(ms)}ms"`;

// ---------------------------------------------------------------- tiles
// Every tile is drawn twice: 840 wide for desktop, 420 wide (m = true) for phones.

function hero(m, s) {
  const [W, G, H, R, P] = m ? [420, 10, 142, 28, 22] : [840, 14, 228, 40, 38];
  const c = new Canvas(W, H + G, `${config.name}, @${config.login}. ${config.role}, ${config.location}. ${config.status}. ${config.tagline}`);

  // Portrait: the GitHub avatar, or a monogram when there isn't one.
  if (config.showAvatar && s.avatar) {
    c.add(
      `<clipPath id="portrait"><rect width="${H}" height="${H}" rx="${R}"/></clipPath>`,
      `<image href="${s.avatar}" width="${H}" height="${H}" preserveAspectRatio="xMidYMid slice" clip-path="url(#portrait)"/>`,
    );
  } else {
    c.tile(0, 0, H, H, "white", R);
    const initials = config.name.split(" ").map((w) => w[0]).join("");
    const size = fit("d", initials, H * 0.56, H * 0.36, -0.03);
    c.text("d", initials, H / 2, H / 2 + size * 0.343, size, { anchor: "middle", track: -0.03 });
    c.sparkle(H * 0.8, H * 0.24, H * 0.075, C.ink).sparkle(H * 0.2, H * 0.78, H * 0.05, C.ink);
    const confetti = [
      [0.2, 0.22, 24, C.pink], [0.5, 0.15, -18, C.cobalt], [0.82, 0.74, -40, C.orange],
      [0.5, 0.85, 12, C.lavender], [0.12, 0.5, 80, C.lime], [0.9, 0.48, 70, C.lime],
    ];
    for (const [x, y, turn, color] of confetti) {
      c.add(
        `<rect x="${n(H * (x - 0.035))}" y="${n(H * (y - 0.012))}" width="${n(H * 0.07)}" height="${n(H * 0.024)}" rx="${n(H * 0.012)}" fill="${color}" transform="rotate(${turn} ${n(H * x)} ${n(H * y)})"/>`,
      );
    }
  }

  const x = H + G + P;
  const max = W - x - P;
  c.tile(H + G, 0, W - H - G, H, "ink", R);
  const nameSize = fit("d", config.name, max, m ? 40 : 84, -0.02);
  c.text("d", config.name, x, m ? 50 : 86, nameSize, { fill: C.paper, track: -0.02 });

  const [handle, small, cy] = m ? [13.5, 11, 76] : [24, 16.5, 127];
  let cx = x + c.text("m", `@${config.login}`, x, cy + handle * 0.34, handle, { fill: C.paper }) + (m ? 10 : 18);
  cx += c.tag(config.status, cx, cy, small, { fill: C.paper, color: C.ink, dot: "#12B347" }) + 10;
  if (m) {
    balance("b", config.tagline, 13.5, max).forEach((line, i) => c.text("b", line, x, 106 + i * 17.5, 13.5, { fill: "#BDBCB6" }));
  } else {
    c.tag(config.location, cx, cy, small, { color: C.paper, stroke: "#4A4A47" });
    c.text("b", config.role, x, 174, fit("b", config.role, max, 21), { fill: C.paper });
    c.text("b", config.tagline, x, 200, fit("b", config.tagline, max, 18.5), { fill: "#A5A49E" });
  }
  return c;
}

/** One line if it fits, otherwise two of roughly equal length. */
function balance(f, str, size, max) {
  if (width(f, str, size) <= max) return [str];
  const words = str.split(" ");
  const splits = words.slice(1).map((_, i) => [words.slice(0, i + 1).join(" "), words.slice(i + 1).join(" ")]);
  const longest = (lines) => Math.max(...lines.map((l) => width(f, l, size)));
  return splits.reduce((a, b) => (longest(b) < longest(a) ? b : a));
}

function stats(m, s) {
  const [W, G, R, P, lab] = m ? [420, 10, 28, 20, 13] : [840, 14, 40, 34, 20];
  const c = new Canvas(W, 10, "");
  const labelY = m ? 34 : 52;

  // Contributions: the year's total, then one bar a month.
  const A = m ? { w: 238, h: 194 } : { w: 478, h: 300 };
  c.tile(0, 0, A.w, A.h, "lime", R);
  c.label("Contributions", P, labelY, lab);
  const total = s.total.toLocaleString("en-US");
  const bigY = m ? 97 : 172;
  c.text("d", total, P, bigY, fit("d", total, A.w - P * 2, m ? 62 : 118, -0.03), { track: -0.03 });
  if (m) c.text("b", "in the last 12 months", P, 119, 13.5);
  else c.label("Last 12 months", A.w - P, labelY, 13.5, { anchor: "end", opacity: 0.62 });

  const base = m ? 174 : 250;
  const tall = m ? 36 : 60;
  const barW = m ? 10.5 : 24;
  const step = (A.w - P * 2 - barW) / 11;
  const peak = Math.max(...s.months.map((mo) => mo.count), 1);
  s.months.forEach((mo, i) => {
    const h = Math.max(mo.count ? (mo.count / peak) * tall : 0, m ? 2.5 : 4);
    const x = P + i * step;
    const r = Math.min(m ? 2.5 : 5, h / 2);
    c.add(
      `<path class="up" ${delay(i * 45)} d="M${n(x)} ${base}V${n(base - h + r)}Q${n(x)} ${n(base - h)} ${n(x + r)} ${n(base - h)}H${n(x + barW - r)}Q${n(x + barW)} ${n(base - h)} ${n(x + barW)} ${n(base - h + r)}V${base}Z" fill="${C.ink}" fill-opacity="${mo.best ? 1 : 0.34}"/>`,
    );
    if (!m) c.text("m", mo.initial, x + barW / 2, base + 20, 13, { anchor: "middle", opacity: mo.best ? 1 : 0.6 });
  });

  // Best streak, with one block per day.
  const B = { x: A.w + G, w: W - A.w - G };
  c.tile(B.x, 0, B.w, A.h, "pink", R);
  const bx = B.x + P;
  c.label("Best streak", bx, labelY, lab);
  c.text("d", String(s.streak), bx, bigY, fit("d", String(s.streak), B.w - P * 2, m ? 62 : 118, -0.03), { track: -0.03 });
  c.text("b", s.streak === 1 ? "day in a row" : "days in a row", bx, m ? 119 : 212, m ? 15 : 26);
  const blocks = Math.min(s.streak, 10);
  const room = B.w - P * 2;
  const pitch = Math.min(m ? 19 : 33, (room + (m ? 4 : 7)) / Math.max(blocks, 1));
  const block = pitch - (m ? 4 : 7);
  for (let i = 0; i < blocks; i++) {
    c.add(`<rect class="pop" ${delay(250 + i * 60)} x="${n(bx + i * pitch)}" y="${n((m ? 174 : 266) - block)}" width="${n(block)}" height="${n(block)}" rx="${n(block * 0.24)}" fill="${C.ink}"/>`);
  }

  // Best month, best day, stars.
  const y = A.h + G;
  const h = m ? 116 : 180;
  const small = (W - G * 2) / 3;
  const wide = small * 1.09;
  const narrow = (W - G * 2 - wide) / 2;
  const third = s.stars ? ["Stars", s.stars.toLocaleString("en-US")] : ["Repos", String(s.repos ?? 0)];
  const trio = [
    ["Best month", s.bestMonth, "lavender", wide],
    ["Best day", s.bestDay, "orange", narrow],
    [...third, "cobalt", narrow],
  ];
  let x = 0;
  for (const [label, value, color, w] of trio) {
    const pad = m ? 17 : 30;
    c.tile(x, y, w, h, color, R);
    c.label(label, x + pad, y + (m ? 31 : 48), m ? 12 : lab, { fill: inkOn(color) });
    c.text("d", value, x + pad, y + h - (m ? 22 : 34), fit("d", value, w - pad * 2, m ? 36 : 68, -0.02), { fill: inkOn(color), track: -0.02 });
    if (color === "cobalt") c.sparkle(x + w - (m ? 24 : 46), y + (m ? 27 : 46), m ? 12 : 24, C.paper);
    x += w + G;
  }

  const plural = (count, word) => `${count} ${word}${count === "1" ? "" : "s"}`;
  c.alt = `${plural(total, "contribution")} in the last 12 months. Best streak: ${plural(String(s.streak), "day")} in a row. Best month: ${s.bestMonth}. Best day: ${s.bestDay}. ${third.join(": ")}.`;
  c.h = y + h + G;
  if (!s.languages.length) return c;

  // Languages: one bar, split by share of code.
  const ly = y + h + G;
  const pad = P;
  const inner = W - pad * 2;
  const [barY, barH] = m ? [ly + 50, 20] : [ly + 74, 30];
  const items = s.languages.map((l) => ({ ...l, text: `${l.lang} ${Math.max(1, Math.round(l.share * 100))}%` }));
  const type = m ? 12.5 : 15.5;
  const sw = type * 0.86;
  const itemW = (item) => sw + type * 0.55 + width("m", item.text, type);
  const spare = (inner - items.reduce((sum, item) => sum + itemW(item), 0)) / Math.max(items.length - 1, 1);
  const between = spare >= type * 0.9 ? Math.min(spare, type * 1.7) : type * 1.3;
  const rows = [[]];
  let lx = 0;
  for (const item of items) {
    const w = itemW(item);
    if (lx && lx + w > inner + 0.5) {
      rows.push([]);
      lx = 0;
    }
    rows.at(-1).push({ ...item, x: lx });
    lx += w + between;
  }
  const line = type * 1.85;
  const lh = barY - ly + barH + type * 2.3 + (rows.length - 1) * line + (m ? 20 : 32) - type * 0.5;
  c.tile(0, ly, W, lh, "ink", R);
  c.label("Languages", pad, ly + (m ? 33 : 52), lab, { fill: C.paper });
  c.text("d", items[0].lang, W - pad, ly + (m ? 33 : 52), m ? 19 : 33, { anchor: "end", fill: C.paper, track: -0.01 });
  c.add(`<clipPath id="bar"><rect x="${pad}" y="${barY}" width="${inner}" height="${barH}" rx="${m ? 7 : 10}"/></clipPath><g class="along"><g clip-path="url(#bar)">`);
  let sx = pad;
  const gap = m ? 2 : 3;
  items.forEach((l, i) => {
    const w = l.share * inner;
    c.add(`<rect x="${n(sx)}" y="${barY}" width="${n(Math.max(w - (i < items.length - 1 ? gap : 0), 1))}" height="${barH}" fill="${l.color}"/>`);
    sx += w;
  });
  c.add("</g></g>");
  rows.forEach((row, i) => {
    const by = barY + barH + type * 1.95 + i * line;
    for (const item of row) {
      c.add(`<rect x="${n(pad + item.x)}" y="${n(by - sw * 0.9)}" width="${n(sw)}" height="${n(sw)}" rx="${n(sw * 0.24)}" fill="${item.color}"/>`);
      c.text("m", item.text, pad + item.x + sw + type * 0.55, by, type, { fill: C.paper });
    }
  });

  c.h = ly + lh + G;
  c.alt += ` Languages: ${items.map((l) => l.text).join(", ")}.`;
  return c;
}

function now(m) {
  const [W, G, H, P] = m ? [420, 10, 62, 24] : [840, 14, 88, 36];
  const { label, title } = config.now;
  const c = new Canvas(W, H + G, `${label}: ${title}`);
  const R = m ? 28 : 40;
  const sw = m ? 1.8 : 2.4;
  const edge = sw * 1.5;
  c.add(
    `<rect width="${W}" height="${H}" rx="${R}" fill="${C.ink}"/>`,
    `<rect x="${edge}" y="${edge}" width="${W - edge * 2}" height="${H - edge * 2}" rx="${R - edge}" fill="none" stroke="${C.paper}" stroke-width="${sw}"/>`,
  );
  const mid = H / 2;
  const [lab, big, arrow] = m ? [13, 22, 12] : [20, 38, 20];
  c.add(`<circle class="blink" cx="${P + lab * 0.28}" cy="${mid}" r="${n(lab * 0.3)}" fill="${C.lime}"/>`);
  c.label(label, P + lab * 1.1, mid + lab * 0.36, lab, { fill: C.paper });
  c.arrow(W - P - arrow / 2, mid, arrow, C.paper, m ? 2.4 : 3.6);
  c.text("d", title, W - P - arrow - (m ? 10 : 16), mid + big * 0.343, big, { anchor: "end", fill: C.paper, track: -0.01 });
  return c;
}

function activity(m, s) {
  const [W, G, R, P, gap] = m ? [420, 10, 26, 18, 1.6] : [840, 14, 40, 32, 3.2];
  // Columns are weeks, Sunday first, the same as GitHub's own graph.
  const start = new Date(`${s.days[0][0]}T00:00:00Z`).getUTCDay();
  const cols = Math.ceil((start + s.days.length) / 7);
  const pitch = (W - P * 2 + gap) / cols;
  const cell = pitch - gap;
  const head = m ? 0 : 26;
  const top = (m ? 18 : 30) + head;
  const H = top + pitch * 7 - gap + (m ? 18 : 30);
  const c = new Canvas(W, H + G, "Contribution graph for the last 12 months");
  c.tile(0, 0, W, H, "ink", R);
  HEAT.forEach((fill, i) => c.defs.set(`h${i}`, `<rect id="h${i}" width="${n(cell)}" height="${n(cell)}" rx="${n(cell * 0.24)}" fill="${fill}"/>`));
  const weeks = Array.from({ length: cols }, () => []);
  s.days.forEach(([, , level], i) => weeks[Math.floor((start + i) / 7)].push([level, (start + i) % 7]));
  weeks.forEach((week, i) => {
    const uses = week.map(([level, row]) => `<use href="#h${level}" x="${n(P + i * pitch)}" y="${n(top + row * pitch)}"/>`);
    c.add(`<g class="fade" ${delay(i * 18)}>${uses.join("")}</g>`);
  });
  if (!m) {
    let previous = "";
    let lastX = -99;
    s.days.forEach(([day], i) => {
      const month = day.slice(0, 7);
      if (month === previous) return;
      previous = month;
      const x = P + Math.floor((start + i) / 7) * pitch;
      if (x - lastX < 40 || x > W - P - 24) return;
      lastX = x;
      const text = new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
      c.text("m", text, x, top - 12, 13, { fill: C.grey });
    });
  }
  return c;
}

function stack(m) {
  const [W, G, R, P] = m ? [420, 10, 28, 22] : [840, 14, 40, 34];
  const c = new Canvas(W, 10, `${config.stack.map((s) => `${s.title}: ${s.items.join(", ")}`).join(". ")}. Also: ${config.alsoUse.join(", ")}.`);
  const tw = m ? W : (W - G) / 2;
  const type = m ? 13 : 16;
  const tagStart = m ? 62 : 118;
  // Measure first so tiles in a row share one height.
  const heights = config.stack.map((s) => new Canvas(0, 0, "").tags(s.items, 0, tagStart, tw - P * 2, type) + (m ? 22 : 34));
  let y = 0;
  config.stack.forEach((s, i) => {
    const x = m ? 0 : i * (tw + G);
    const h = m ? heights[i] : Math.max(...heights);
    const color = inkOn(s.color);
    c.tile(x, y, tw, h, s.color, R);
    c.text("d", s.title, x + P, y + (m ? 43 : 66), m ? 27 : 44, { fill: color, track: -0.02 });
    if (m) c.text("b", s.note, x + tw - P, y + 43, 13.5, { fill: color, anchor: "end" });
    else c.text("b", s.note, x + P, y + 95, 18, { fill: color });
    const tagStyle = onDark.has(s.color) ? { fill: C.paper, color: C.ink } : { fill: C.ink, color: C.paper };
    c.tags(s.items, x + P, y + tagStart, tw - P * 2, type, tagStyle);
    if (m) y += h + G;
  });
  if (!m) y = Math.max(...heights) + G;

  if (m) {
    const also = { start: 48, end: 22 };
    const h = new Canvas(0, 0, "").tags(config.alsoUse, 0, also.start, W - P * 2, type) + also.end;
    c.tile(0, y, W, h, "ink", R);
    c.label("Also use", P, y + 33, 13, { fill: C.paper });
    c.tags(config.alsoUse, P, y + also.start, W - P * 2, type, { color: C.paper, stroke: "#4A4A47" });
    y += h;
  } else {
    const h = 88;
    c.tile(0, y, W, h, "ink", R);
    c.label("Also use", P + 2, y + h / 2 + 7, 20, { fill: C.paper });
    const tagW = (t) => width("m", t, type) + type * 1.9;
    let x = W - P - config.alsoUse.reduce((sum, t) => sum + tagW(t), 0) - (config.alsoUse.length - 1) * type * 0.5;
    for (const item of config.alsoUse) x += c.tag(item, x, y + h / 2, type, { color: C.paper, stroke: "#4A4A47" }) + type * 0.5;
    y += h;
  }
  c.h = y + G;
  return c;
}

// Half-width tiles. `side` is 0 for left, 1 for right, so the gap between them lands in the middle.
function project(m, p, side) {
  const [W, G, H, R, P] = m ? [210, 10, 164, 28, 20] : [420, 14, 208, 40, 32];
  const c = new Canvas(W, H + G, `${p.title}: ${p.about}`);
  const w = W - G / 2;
  const x = side ? G / 2 : 0;
  const color = inkOn(p.color);
  c.tile(x, 0, w, H, p.color, R);
  c.label(p.type, x + P, m ? 33 : 52, m ? 12.5 : 18, { fill: color });
  const r = m ? 14 : 23;
  const [ax, ay] = [x + w - P - r + (m ? 4 : 6), m ? 29 : 46];
  c.add(`<circle cx="${n(ax)}" cy="${ay}" r="${r}" fill="${color}"/>`);
  c.arrow(ax, ay, m ? 9 : 14, C[p.color], m ? 2 : 2.8);
  const max = w - P * 2;
  if (m) {
    const lines = p.title.split(" ");
    const size = Math.min(...lines.map((l) => fit("d", l, max, 27, -0.02)));
    lines.forEach((l, i) => c.text("d", l, x + P, H - 48 - (lines.length - 1 - i) * size * 1.02, size, { fill: color, track: -0.02 }));
    c.text("m", p.stack, x + P, H - 22, fit("m", p.stack, max, 12), { fill: color });
  } else {
    c.text("d", p.title, x + P, 120, fit("d", p.title, max, 42, -0.02), { fill: color, track: -0.02 });
    c.text("b", p.about, x + P, 153, fit("b", p.about, max, 17.5), { fill: color });
    c.text("m", p.stack, x + P, 179, 15, { fill: color });
  }
  return c;
}

function portfolio(m) {
  const [W, G, H, R, P] = m ? [420, 10, 92, 28, 22] : [840, 14, 130, 40, 36];
  const host = new URL(config.portfolio).host;
  const c = new Canvas(W, H + G, `Portfolio: ${host}`);
  c.tile(0, 0, W, H, "cobalt", R);
  c.label("Portfolio", P, m ? 33 : 50, m ? 12.5 : 18, { fill: C.paper });
  const r = m ? 14 : 27;
  c.add(`<circle cx="${W - P - r}" cy="${m ? 29 : H / 2}" r="${r}" fill="${C.paper}"/>`);
  c.arrow(W - P - r, m ? 29 : H / 2, m ? 9 : 16, C.cobalt, m ? 2 : 3);
  c.text("d", host, P, m ? 68 : 98, fit("d", host, W - P * 2 - (m ? 0 : r * 2 + 24), m ? 24 : 40, -0.02), { fill: C.paper, track: -0.02 });
  return c;
}

// Quarter-width tiles.
function social(m, l, i) {
  const [W, G, H, R] = m ? [105, 10, 72, 24] : [210, 14, 104, 34];
  const c = new Canvas(W, H + G, `${l.label}: ${l.handle}`);
  const w = W - (G * 3) / 4;
  const x = (i * G) / 4;
  c.tile(x, 0, w, H, "ink", R);
  if (m) {
    c.text("d", l.short, x + w / 2, H / 2 + 8, 24, { fill: C.paper, anchor: "middle" });
  } else {
    const P = 24;
    c.label(l.label, x + P, 42, 15, { fill: C.paper });
    c.arrow(x + w - P - 5, 36, 12, C.paper, 2.4);
    c.text("b", l.handle, x + P, 76, fit("b", l.handle, w - P * 2, 16.5), { fill: "#BDBCB6" });
  }
  return c;
}

// ---------------------------------------------------------------- output

const saved = existsSync(dataFile) ? json("data.json") : null;
const token = process.env.GITHUB_TOKEN;
let data = saved;
if (token) {
  try {
    data = await fetchStats(token);
    data.avatar ??= saved?.avatar ?? null;
    writeFileSync(dataFile, JSON.stringify(data).replace(/\],\[/g, "],\n["));
  } catch (error) {
    if (!saved) throw error;
    console.log(`::warning::Kept yesterday's numbers. ${error.message}`);
  }
}
if (!data) throw new Error("No saved numbers yet. Run once with GITHUB_TOKEN set.");

const s = summarise(data);
mkdirSync(assets, { recursive: true });
const tiles = new Map();
const tile = (name, draw) => {
  const desktop = draw(false);
  writeFileSync(join(assets, `${name}.svg`), desktop.toString());
  writeFileSync(join(assets, `${name}-m.svg`), draw(true).toString());
  tiles.set(name, desktop.alt);
};
tile("hero", (m) => hero(m, s));
tile("stats", (m) => stats(m, s));
tile("now", now);
tile("activity", (m) => activity(m, s));
tile("stack", stack);
config.projects.forEach((p, i) => tile(`project-${p.id}`, (m) => project(m, p, i % 2)));
tile("portfolio", portfolio);
config.links.forEach((l, i) => tile(`link-${l.id}`, (m) => social(m, l, i)));

// Clear out tiles for anything that has been removed from the config.
for (const file of readdirSync(assets)) {
  if (file.endsWith(".svg") && !tiles.has(file.replace(/(-m)?\.svg$/, ""))) rmSync(join(assets, file));
}

// The README between the two bento markers is rewritten; everything outside them is left alone.
const img = (name, size, href) =>
  `<a href="${href}"><picture><source media="(max-width: 767px)" srcset="assets/${name}-m.svg"><img src="assets/${name}.svg" width="${size}" align="top" alt="${escape(tiles.get(name))}"></picture></a>`;
// Tiles that share a row must have no space between them, hence the comments.
const row = (list) => list.join("<!--\n-->");
const pairs = config.projects.reduce((rows, p, i) => (i % 2 ? rows.at(-1).push(p) : rows.push([p]), rows), []);
const profile = `https://github.com/${config.login}`;
const block = [
  "<!-- bento:start  Generated by bento/build.mjs. Edit bento/config.json, not this block. -->",
  '<p align="center">',
  img("hero", "100%", config.portfolio),
  img("stats", "100%", `${profile}?tab=repositories`),
  img("now", "100%", config.now.url),
  img("activity", "100%", profile),
  img("stack", "100%", `${profile}?tab=repositories`),
  ...pairs.map((pair) => row(pair.map((p) => img(`project-${p.id}`, "50%", p.url)))),
  img("portfolio", "100%", config.portfolio),
  row(config.links.map((l) => img(`link-${l.id}`, "25%", l.url))),
  "</p>",
  "<!-- bento:end -->",
].join("\n");

const readmeFile = join(root, "README.md");
const readme = readFileSync(readmeFile, "utf8");
const markers = /<!-- bento:start[\s\S]*?<!-- bento:end -->/;
if (!markers.test(readme)) throw new Error("README.md has lost its bento:start and bento:end markers.");
writeFileSync(readmeFile, readme.replace(markers, () => block));

console.log(`Drew ${tiles.size * 2} tiles: ${tiles.get("stats")}`);
