// Full page navigations, for redirects that leave the SPA. Tests replace these.
export const browser = {
  assign: (url: string) => window.location.assign(url),
};
