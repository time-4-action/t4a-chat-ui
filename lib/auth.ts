import { Auth0Client } from "@auth0/nextjs-auth0/server";

// The library wants the bare host name and refuses to start with https:// in front or a slash at the end.
const domain = (process.env.AUTH0_DOMAIN ?? "")
  .trim()
  .toLowerCase()
  .replace(/^https?:\/\//, "")
  .replace(/\/.*$/, "");

export const auth0 = new Auth0Client({
  domain: domain || undefined,
  authorizationParameters: {
    scope: "openid profile email offline_access",
    audience: process.env.AUTH0_MCP_AUDIENCE,
  },
});
