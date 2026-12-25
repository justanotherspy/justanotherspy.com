import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';

export const GET: APIRoute = async ({ site }) => {
  const projects = await getCollection('projects');
  const posts = await getCollection('writing');

  const paths = [
    '/',
    '/projects/',
    '/writing/',
    '/dead-drop/',
    '/numbers/',
    '/clawds-fable/',
    ...projects.map(p => `/projects/${p.id}/`),
    ...posts.map(p => `/writing/${p.id}/`),
  ];

  const urls = paths
    .map(path => `  <url><loc>${new URL(path, site).href}</loc></url>`)
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;

  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
  });
};
