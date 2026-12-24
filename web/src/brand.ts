/**
 * Event branding for this checkout.
 *
 * Thai.GER Supporters Bangkok (https://thaigersupporters.info) is the charity
 * football tournament & fundraiser this build is dressed for. The gala theme in
 * theme.css stays the generic default. To dress another event:
 *   1. Set `id` to a `[data-theme]` block (gala, calm, or a new file in
 *      web/public/themes/) and the same value on <html data-theme> in index.html.
 *   2. Point the logo sources at that event's files, or use "" to show no logo.
 *   3. Put any extra overrides in web/public/custom.css.
 */
export const brand = {
  id: "thaiger",
  name: "Thai.GER Supporters Bangkok",
  shortName: "Thai.GER Auction",
  tagline: "Scoring for Charity · since 2010",
  siteUrl: "https://thaigersupporters.info",
  siteHost: "thaigersupporters.info",
  email: "thaigersup@gmail.com",
  /**
   * Header logo served by thaigersupporters.info, byte for byte.
   * 1280×719. Do not crop, recolor, or redraw this file.
   */
  logoSourceUrl: "https://thaigersupporters.info/assets/logo.png",
  logoWidth: 1280,
  logoHeight: 719,
  /** Official Thai.GER Supporters Bangkok logo. Empty string hides it. */
  markSrc: "/brand/thaiger/logo.png",
  lockupSrc: "/brand/thaiger/logo.png",
  markSmallSrc: "/brand/thaiger/logo-320.png",
  themeColor: "#141414",
  backgroundColor: "#141414",
  icon32: "/brand/thaiger/favicon-32x32.png",
  icon180: "/brand/thaiger/favicon-180x180.png",
  icon192: "/brand/thaiger/favicon-192x192.png",
  icon512: "/brand/thaiger/favicon-192x192.png",
} as const;
