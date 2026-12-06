// Writes the static half of the sitemap. Runs before every build (package.json
// "prebuild"), so it ships with each Vercel deploy.
//
//   public/sitemap.xml          sitemap index (what robots.txt points at)
//   public/sitemap-pages.xml    the site's fixed pages, listed here from LOCATIONS
//   /sitemap-listings.xml       NOT written here: generated per request by the
//                               backend and proxied by Vercel (see vercel.json),
//                               so listing URLs are always current. When it was
//                               built here, it only refreshed on a deploy and
//                               was ~75% dead links by Dec 2026.
//
// No network access: the build no longer depends on the API being awake.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { LOCATIONS } from '../src/locations.js';

const SITE_URL = 'https://www.norcalthrifting.com';
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>';
const NS = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';

const pages = ['/', '/thrift-stores', '/contact', ...Object.values(LOCATIONS).map(loc => loc.path)];

const pagesXml = `${XML_HEAD}\n<urlset ${NS}>\n${pages.map(p => `  <url><loc>${SITE_URL}${p}</loc></url>`).join('\n')}\n</urlset>\n`;
const indexXml = `${XML_HEAD}\n<sitemapindex ${NS}>\n${
  ['sitemap-pages.xml', 'sitemap-listings.xml'].map(f => `  <sitemap><loc>${SITE_URL}/${f}</loc></sitemap>`).join('\n')
}\n</sitemapindex>\n`;

writeFileSync(path.join(PUBLIC_DIR, 'sitemap-pages.xml'), pagesXml);
writeFileSync(path.join(PUBLIC_DIR, 'sitemap.xml'), indexXml);
console.log(`[sitemap] wrote sitemap.xml (index) and sitemap-pages.xml (${pages.length} pages)`);
