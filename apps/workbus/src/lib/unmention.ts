// A quote with no mention markup, so quoting someone's text notifies no one and reads as words: a
// seat's mention (@[worker:workbus-app+op]) is its key, anyone else's its ID or handle bare. Pure.

export const unmention = (text: string) =>
  text
    .replace(/@\[worker:workbus-app\+([a-z0-9-]+)\]/g, '$1')
    .replace(/@\[([^\]]+)\]/g, '$1')
    .replace(/(^|[^\w.@])@([a-z][a-z0-9-]*)/gi, '$1$2')
