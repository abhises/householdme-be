import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import type { PostType } from "../generated/prisma/enums.js";
import { HttpError, notFound, parseBody } from "../lib/http.js";
import { getAllSettings, getSetting } from "../lib/settings.js";
import { contactSchema, subscribeSchema } from "../schemas/content.js";
import { hasAdminSession } from "../middleware/auth.js";
import { z } from "zod";

/**
 * Read-only API used by the public website. Responses contain only published content.
 */
export const publicRouter = Router();

const authorCard = { select: { slug: true, name: true, role: true, short: true, imageUrl: true } } as const;
/** Only the columns a guide card shows. Full bodies (html, sections, full, faq…) can be megabytes per post. */
const guideCardSelect = {
  id: true,
  slug: true,
  type: true,
  title: true,
  short: true,
  intro: true,
  modelsTested: true,
  testWeeks: true,
  updatedLabel: true,
  publishedLabel: true,
  photoNote: true,
  coverImage: true,
  heroImage: true,
  sortOrder: true,
  updatedAt: true,
  category: { select: { slug: true, name: true } },
  author: { select: { slug: true, name: true, role: true, imageUrl: true } },
  products: { select: { slug: true, name: true, rank: true }, orderBy: { rank: "asc" as const }, take: 1 },
};

/** Public lists show at most 25 items per page (?page=1, 2, …). */
export const PUBLIC_PAGE_SIZE = 25;
function publicPage(query: Record<string, unknown>) {
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  return { page, pageSize: PUBLIC_PAGE_SIZE, skip: (page - 1) * PUBLIC_PAGE_SIZE, take: PUBLIC_PAGE_SIZE };
}
const published = { published: true };

// Layout data: navigation categories, footer, global switches.
publicRouter.get("/layout", async (_req, res) => {
  const [categories, infoPages, site] = await Promise.all([
    prisma.category.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { slug: true, name: true, _count: { select: { guides: { where: published } } } },
    }),
    prisma.infoPage.findMany({ where: published, orderBy: { sortOrder: "asc" }, select: { slug: true, title: true } }),
    getSetting("site"),
  ]);
  res.json({ categories, infoPages, site });
});

/** Posts for a front-page section: the picked slugs (in order), topped up with the newest posts of that type. */
const HOME_SECTION_SIZE = 3;
async function homeSection(type: PostType, slugs: string[], min = HOME_SECTION_SIZE) {
  const picked = slugs.length ? await prisma.guide.findMany({ where: { slug: { in: slugs }, type, ...published }, select: guideCardSelect }) : [];
  const ordered = slugs.map((s) => picked.find((g) => g.slug === s)).filter((g): g is (typeof picked)[number] => !!g);
  if (ordered.length >= min) return ordered;
  const fill = await prisma.guide.findMany({
    where: { type, ...published, slug: { notIn: ordered.map((g) => g.slug) } },
    select: guideCardSelect,
    orderBy: { createdAt: "desc" },
    take: min - ordered.length,
  });
  return [...ordered, ...fill];
}

publicRouter.get("/home", async (_req, res) => {
  const settings = await getAllSettings();
  const { home } = settings;
  const [hero, guides, reviews, comparisons, infoPosts, categories, testers, secondary] = await Promise.all([
    prisma.guide.findFirst({ where: { slug: home.heroGuideSlug, ...published }, select: guideCardSelect }),
    homeSection("BUYING_GUIDE", home.guideSlugs),
    homeSection("SINGLE_REVIEW", home.reviewSlugs ?? []),
    homeSection("COMPARISON", home.comparisonSlugs ?? []),
    homeSection("INFO_ARTICLE", home.infoSlugs ?? []),
    prisma.category.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { slug: true, name: true, _count: { select: { guides: { where: published } } } },
    }),
    prisma.author.findMany({ where: { isTester: true }, orderBy: { sortOrder: "asc" }, ...authorCard }),
    home.heroSecondaryProductSlug
      ? prisma.product.findUnique({ where: { slug: home.heroSecondaryProductSlug }, select: { slug: true, name: true } })
      : null,
  ]);
  res.json({ home, steps: settings.method.steps, hero, heroSecondary: secondary, guides, reviews, comparisons, infoPosts, categories, testers });
});

publicRouter.get("/categories/:slug", async (req, res) => {
  const { page, pageSize, skip, take } = publicPage(req.query);
  const cat = await prisma.category.findUnique({ where: { slug: req.params.slug } });
  if (!cat) throw notFound("Category");
  const inCat = { categoryId: cat.id, ...published };
  const [guides, total, others, authorRows] = await Promise.all([
    prisma.guide.findMany({ where: inCat, select: guideCardSelect, orderBy: { sortOrder: "asc" }, skip, take }),
    prisma.guide.count({ where: inCat }),
    prisma.category.findMany({ where: { id: { not: cat.id } }, orderBy: { sortOrder: "asc" }, select: { slug: true, name: true } }),
    prisma.guide.findMany({ where: inCat, distinct: ["authorId"], select: { authorId: true } }),
  ]);
  const authors = await prisma.author.findMany({ where: { id: { in: authorRows.map((r) => r.authorId) } }, orderBy: { sortOrder: "asc" }, ...authorCard });
  res.json({ category: { ...cat, guides }, authors, others, total, page, pageSize });
});

publicRouter.get("/guides/:slug", async (req, res) => {
  // Signed-in admins can preview drafts (?preview=1 on the site)
  const draftOk = req.query.preview === "1" && hasAdminSession(req);
  const guide = await prisma.guide.findFirst({
    where: { slug: req.params.slug, ...(draftOk ? {} : published) },
    include: {
      category: { select: { slug: true, name: true } },
      author: true,
      products: { orderBy: { rank: "asc" } },
    },
  });
  if (!guide) throw notFound("Guide");
  const site = await getSetting("site");
  const [reviewer, related, compareProducts] = await Promise.all([
    prisma.author.findUnique({ where: { slug: site.reviewerSlug }, ...authorCard }),
    Promise.all([
      prisma.guide.findMany({ where: { id: { not: guide.id }, categoryId: guide.categoryId, ...published }, select: guideCardSelect, orderBy: { sortOrder: "asc" }, take: 3 }),
      prisma.guide.findMany({ where: { categoryId: { not: guide.categoryId }, ...published }, select: guideCardSelect, orderBy: { sortOrder: "asc" }, take: 3 }),
    ]).then(([same, other]) => [...same, ...other]),
    // The long-form compare table/deep dives may reference products by slug
    prisma.product.findMany({ where: { guideId: guide.id } }),
  ]);
  related.sort((a, b) => Number(b.category.slug === guide.category.slug) - Number(a.category.slug === guide.category.slug));
  res.json({ guide, reviewer, related: related.slice(0, 3), compareProducts, site });
});

publicRouter.get("/products/:slug", async (req, res) => {
  const product = await prisma.product.findUnique({
    where: { slug: req.params.slug },
    include: {
      guide: {
        include: {
          category: { select: { slug: true, name: true } },
          author: true,
          products: { orderBy: { rank: "asc" } },
        },
      },
    },
  });
  const draftOk = req.query.preview === "1" && hasAdminSession(req);
  if (!product || (!product.guide.published && !draftOk)) throw notFound("Product");
  const site = await getSetting("site");
  const [reviewer, sameCat, otherCat] = await Promise.all([
    prisma.author.findUnique({ where: { slug: site.reviewerSlug }, ...authorCard }),
    prisma.guide.findMany({
      where: { id: { not: product.guideId }, categoryId: product.guide.categoryId, ...published },
      select: { slug: true, title: true },
      take: 2,
    }),
    prisma.guide.findMany({
      where: { categoryId: { not: product.guide.categoryId }, ...published },
      select: { slug: true, title: true },
      orderBy: { sortOrder: "asc" },
      take: 2,
    }),
  ]);
  res.json({ product, reviewer, related: [...sameCat, ...otherCat].slice(0, 2), site });
});

publicRouter.post("/products/:slug/feedback", async (req, res) => {
  const { helpful } = parseBody(z.object({ helpful: z.boolean() }), req.body);
  await prisma.product.update({
    where: { slug: req.params.slug },
    data: helpful ? { helpfulYes: { increment: 1 } } : { helpfulNo: { increment: 1 } },
  });
  res.status(204).end();
});

publicRouter.get("/authors/:slug", async (req, res) => {
  const author = await prisma.author.findUnique({ where: { slug: req.params.slug } });
  if (!author) throw notFound("Author");
  const site = await getSetting("site");
  const isReviewer = author.slug === site.reviewerSlug;
  const guides = await prisma.guide.findMany({
    where: isReviewer ? published : { authorId: author.id, ...published },
    select: {
      slug: true,
      title: true,
      coverImage: true,
      updatedLabel: true,
      products: { orderBy: { rank: "asc" }, take: 1, select: { slug: true, name: true, images: true } },
    },
    orderBy: { sortOrder: "asc" },
  });
  res.json({ author, guides, isReviewer });
});

publicRouter.get("/team", async (_req, res) => {
  const team = await prisma.author.findMany({ where: { onTeam: true }, orderBy: { sortOrder: "asc" }, ...authorCard });
  res.json({ team });
});

publicRouter.get("/method", async (_req, res) => {
  const [method, team] = await Promise.all([
    getSetting("method"),
    prisma.author.findMany({ where: { onTeam: true }, orderBy: { sortOrder: "asc" }, ...authorCard }),
  ]);
  res.json({ method, team });
});

publicRouter.get("/info/:slug", async (req, res) => {
  // Signed-in admins can preview drafts (?preview=1 on the site)
  const draftOk = req.query.preview === "1" && hasAdminSession(req);
  const page = await prisma.infoPage.findUnique({ where: { slug: req.params.slug } });
  if (!page || (!page.published && !draftOk)) throw notFound("Page");
  const links = await prisma.infoPage.findMany({ where: published, orderBy: { sortOrder: "asc" }, select: { slug: true, title: true } });
  res.json({ page, links });
});

publicRouter.get("/deals", async (req, res) => {
  const { page, pageSize, skip, take } = publicPage(req.query);
  const where = { active: true, product: { guide: published } };
  const [deals, total, site] = await Promise.all([
    prisma.deal.findMany({
      where,
      orderBy: { sortOrder: "asc" },
      include: { product: { include: { guide: { select: { slug: true, short: true } } } } },
      skip,
      take,
    }),
    prisma.deal.count({ where }),
    getSetting("site"),
  ]);
  res.json({ deals, site, total, page, pageSize });
});

// Every public URL slug, used by the site's sitemap.xml. Only published content is listed.
publicRouter.get("/sitemap", async (_req, res) => {
  const [categories, guides, products, authors, infoPages] = await Promise.all([
    prisma.category.findMany({
      where: { guides: { some: published } },
      orderBy: { sortOrder: "asc" },
      select: { slug: true, updatedAt: true },
    }),
    prisma.guide.findMany({ where: published, orderBy: { sortOrder: "asc" }, select: { slug: true, updatedAt: true } }),
    prisma.product.findMany({ where: { guide: published }, orderBy: { rank: "asc" }, select: { slug: true, updatedAt: true } }),
    prisma.author.findMany({ orderBy: { sortOrder: "asc" }, select: { slug: true, updatedAt: true } }),
    prisma.infoPage.findMany({ where: published, orderBy: { sortOrder: "asc" }, select: { slug: true, updatedAt: true } }),
  ]);
  res.json({ categories, guides, products, authors, infoPages });
});

const POST_TYPE_LABEL: Record<string, string> = {
  BUYING_GUIDE: "Buying guide",
  SINGLE_REVIEW: "Review",
  COMPARISON: "Comparison",
  INFO_ARTICLE: "Article",
};
const guideResult = (g: { type: string; title: string; slug: string; modelsTested: number; category: { name: string } }) => ({
  type: POST_TYPE_LABEL[g.type] ?? "Article",
  title: g.title,
  meta: g.modelsTested > 0 ? `${g.category.name} · ${g.modelsTested} models tested` : g.category.name,
  href: `/${g.slug}`,
});

publicRouter.get("/search", async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const like = { contains: q, mode: "insensitive" as const };
  const { page, pageSize, skip, take } = publicPage(req.query);
  if (!q) {
    const guides = await prisma.guide.findMany({ where: published, select: guideCardSelect, orderBy: { sortOrder: "asc" } });
    const results = guides.map((g) => guideResult(g));
    res.json({ q, results: results.slice(skip, skip + take), total: results.length, page, pageSize });
    return;
  }
  const [guides, products, authors, categories] = await Promise.all([
    prisma.guide.findMany({ where: { ...published, OR: [{ title: like }, { short: like }, { intro: like }] }, select: guideCardSelect }),
    prisma.product.findMany({
      where: { guide: published, OR: [{ name: like }, { verdict: like }] },
      select: { slug: true, name: true, label: true, score: true, guide: { select: { title: true } } },
    }),
    prisma.author.findMany({ where: { OR: [{ name: like }, { role: like }] }, select: { slug: true, name: true, role: true } }),
    prisma.category.findMany({ where: { OR: [{ name: like }, { intro: like }] }, select: { slug: true, name: true, intro: true } }),
  ]);
  const results = [
    ...guides.map((g) => guideResult(g)),
    ...products.map((p) => ({ type: "Review", title: `${p.name} review`, meta: `${p.label} in ${p.guide.title.toLowerCase()} · ${p.score.toFixed(1)}`, href: `/review/${p.slug}` })),
    ...authors.map((a) => ({ type: "Editorial team", title: a.name, meta: a.role, href: `/author/${a.slug}` })),
    ...categories.map((c) => ({ type: "Category", title: c.name, meta: c.intro, href: `/category/${c.slug}` })),
  ];
  res.json({ q, results: results.slice(skip, skip + take), total: results.length, page, pageSize });
});

publicRouter.post("/subscribe", async (req, res) => {
  const { email, source } = parseBody(subscribeSchema, req.body);
  await prisma.subscriber.upsert({ where: { email }, create: { email, source }, update: {} });
  res.status(201).json({ ok: true });
});

// Small in-memory limiter for the contact form: 5 messages per IP per 15 minutes.
const CONTACT_WINDOW_MS = 15 * 60 * 1000;
const CONTACT_MAX = 5;
const contactHits = new Map<string, number[]>();

publicRouter.post("/contact", async (req, res) => {
  const ip = req.ip ?? "unknown";
  const now = Date.now();
  const recent = (contactHits.get(ip) ?? []).filter((t) => now - t < CONTACT_WINDOW_MS);
  if (recent.length >= CONTACT_MAX) throw new HttpError(429, "Too many messages. Please try again in a few minutes.");
  recent.push(now);
  contactHits.set(ip, recent);
  if (contactHits.size > 5000) for (const [k, v] of contactHits) if (v.every((t) => now - t >= CONTACT_WINDOW_MS)) contactHits.delete(k);

  const { website, ...data } = parseBody(contactSchema, req.body);
  // Honeypot filled in: pretend it worked so bots don't retry.
  if (!website) {
    await prisma.contactMessage.create({
      data: { ...data, ip, userAgent: req.get("user-agent")?.slice(0, 300) ?? null },
    });
  }
  res.status(201).json({ ok: true });
});
