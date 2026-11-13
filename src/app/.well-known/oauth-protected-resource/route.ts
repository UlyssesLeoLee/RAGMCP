import { protectedResourceHandler, metadataCorsOptionsRequestHandler } from 'mcp-handler';
import { getIssuer } from '@/lib/oauth/issuer';

/**
 * RFC 9728 Protected Resource Metadata (design §4.2②).
 * Points OAuth-capable MCP clients (claude.ai, ChatGPT) at this same origin's
 * authorization server.
 */
function handlerFor(req: Request) {
  const issuer = getIssuer(req);
  const h = protectedResourceHandler({ authServerUrls: [issuer] });
  return h(req);
}

export const GET = handlerFor;
export const OPTIONS = metadataCorsOptionsRequestHandler();
