// Every path except /assets/* (dist/_routes.json) lands here. Pages HTML comes from `npm run build`.
import pages from '../src/generated/pages.js';
import { createHandler } from '../src/app.js';

const handle = createHandler({ pages });
export const onRequest = (ctx) => handle(ctx.request, ctx.env);
