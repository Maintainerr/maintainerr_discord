// Schemes are case-insensitive, so HTTPS:// is a link too.
export const URLS = /https?:\/\/[^\s)\]>]+/gi

// Published routes can retain legacy product names.
export function useSeerrName(value) {
  let out = ''
  let last = 0
  for (const match of value.matchAll(URLS)) {
    out +=
      value
        .slice(last, match.index)
        .replace(/Overseerr|Jellyseerr/gi, 'Seerr') + match[0]
    last = match.index + match[0].length
  }
  return out + value.slice(last).replace(/Overseerr|Jellyseerr/gi, 'Seerr')
}
