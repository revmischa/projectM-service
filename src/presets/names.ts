/** Hidden wherever they are, since authors like to glue words together. */
const ANYWHERE = [
  ...['fuck', 'motherf', 'whore', 'asshole', 'lamersass', 'bitch', 'slut', 'milf', 'jizz', 'dildo'],
  ...['masturbat', 'nigger', 'nigga', 'faggot'],
  // Nothing to read next to one's own song.
  ...[
    'genocid',
    'holocaust',
    'suicid',
    'murder',
    'terroris[mt]',
    'killing myself',
    'kill me(?![a-z])',
  ],
  // Not in Scunthorpe, Pissarro, "pushit", shitake, or an author who misspells "shifter".
  ...['(?<!s)cunt', 'piss(?!ar)', '(?<!pu)shit(?!a|er(?![a-z]))'],
];

/** Hidden only as words of their own, or glass, peacock and Titanic would be too. */
const WORDS = [
  ...['ass', 'arse', 'cocks?', 'dick(?:s|head|ed|less)?', 'tits?', 'titty', 'cum', 'rape[ds]?'],
  ...['semen', 'sperm', 'orgy', 'orgasm', 'ejaculate', 'anus', 'penis', 'vagina', 'butthole'],
  ...['boobs?', 'wank(?:er|ers|ery|ing)?', 'slaves?', 'slaver(?:y|ies)'],
];

const HIDDEN = new RegExp(
  `${ANYWHERE.join('|')}|(?<![a-z])(?:${WORDS.join('|')})(?![a-z])`,
  // Letters only: names also use digits and underscores between words.
  'i',
);

/** The authors' names for presets, except for those we'd rather not show. */
export function shownName({ id, name }: { id: string; name: string }): string {
  return HIDDEN.test(name) ? `Untitled ${id.slice(0, 6)}` : name;
}
