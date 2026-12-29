/**
 * Words never served in practice or benchmarks: slurs, strong profanity and explicit
 * sexual terms. They come from word-frequency lists of real web text; a public typing
 * trainer shouldn't put them in front of people. (Medical and news vocabulary stays.)
 */
const BLOCKED = new Set(
  (
    "fuck fucking fucked fucker fuckers fucks motherfucker motherfuckers shit shitty shits bullshit bitch bitches cunt cunts " +
    "nigger niggers nigga niggas faggot faggots fag fags dyke dykes tranny trannies spic spics kike kikes chink chinks " +
    "retard retards retarded whore whores slut sluts twat wank wanker wankers cock cocks dick dicks pussy pussies asshole assholes " +
    "cum porn porno pornography tits titties boobs dildo dildos horny blowjob handjob jizz"
  ).split(" "),
);

export function isBlocked(word: string): boolean {
  return BLOCKED.has(word.toLowerCase().replace(/[^a-z]/g, ""));
}

/** A sentence is dropped if any of its words is blocked. */
export function cleanSentence(s: string): boolean {
  return !s.split(/\s+/).some(isBlocked);
}
