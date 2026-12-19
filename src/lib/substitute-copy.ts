/**
 * The two ways a substitute is worded (#986, decision 16): a label where one
 * fits, a sentence elsewhere. Imports nothing, so client code and the embed
 * can use it.
 */
export function substituteLabel(name: string): string {
  return `Substitute: ${name}`;
}

export function substituteSentence(name: string): string {
  return `${name} is teaching this class`;
}

/**
 * The clause a `substitute_changed` row carries when a substitute was set or
 * changed. It names no one: the email swaps it for `substituteSentence` of
 * the entry's current name when it is sent (`renderNotificationEmail`).
 */
export const SUBSTITUTE_TEACHING_COPY = 'a substitute is teaching this class';
