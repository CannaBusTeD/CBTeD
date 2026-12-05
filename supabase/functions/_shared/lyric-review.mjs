const SONG_WORKFLOWS = ["song_video", "song_video_publish", "idea_to_publish_audio"];
const SECTION = /^\s*(?:\[([^\]\n]+)\]|((?:pre[- ]?chorus|post[- ]?chorus|verse|chorus|refrain|bridge|intro|outro)(?:\s+\d+)?):?)\s*$/i;
const SECTION_NAME = /\b(?:pre[- ]?chorus|post[- ]?chorus|verse|chorus|refrain|bridge|intro|outro)\b/i;
const COMMON = new Set("about after again all and are back been before but can could did does down for from get got had has have here him his how into its just know let like look made make may more much must never new now off one only other our out over said same say see she should some still take than that the their them then there these they thing think this those through time too two under until very want was way well were what when where which while who will with would yeah you your".split(" "));
const CHECKS = {
  word_repetition: "Word repetition",
  image_repetition: "Repeated imagery",
  sung_flow: "Sung flow",
  register: "Register"
};
const checkSchema = {
  type: "object", additionalProperties: false,
  properties: {status: {type: "string", enum: ["clear", "repair"]}, finding: {type: "string"}},
  required: ["status", "finding"]
};
export const lyricCheckSchema = {
  type: "object", additionalProperties: false,
  properties: Object.fromEntries(Object.keys(CHECKS).map(key => [key, checkSchema])),
  required: Object.keys(CHECKS)
};

export function isLyricDraft(workflow, sourceKind, manuscript, brief) {
  if (SONG_WORKFLOWS.includes(workflow) || ["song", "lyrics"].includes(sourceKind?.trim().toLowerCase())) return true;
  const sections = new Set((manuscript || "").split("\n").flatMap(line => {
    const section = line.match(SECTION);
    return (section?.[1] || section?.[2] || "").toLowerCase().match(/\b(?:verse|chorus|refrain|bridge)\b/g) || [];
  }));
  return sections.size >= 2 || /\b(?:write (?:a |the )?(?:new )?(?:song|lyrics)|new song|song lyrics|original lyrics?|lyric sheet)\b/i.test(brief || "");
}

function words(line) {
  return (line.toLowerCase().match(/\p{L}+(?:['’]\p{L}+)*/gu) || [])
    .filter(word => word.length >= 3 && !COMMON.has(word));
}

export function lyricEvidence(manuscript, catalogue) {
  const occurrences = new Map();
  const hookLines = new Map();
  const sungLines = [];
  let chorus = false;
  for (const [index, line] of (manuscript || "").split("\n").entries()) {
    if (!line.trim()) continue;
    const section = line.match(SECTION);
    if (section) {
      const name = (section[1] || section[2]).match(SECTION_NAME)?.[0];
      if (name) chorus = /^(?:chorus|refrain)$/i.test(name);
      continue;
    }
    const phrase = line.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!phrase) continue;
    sungLines.push({number: index + 1, chorus, phrase, tokens: words(line)});
    if (chorus) hookLines.set(phrase, (hookLines.get(phrase) || 0) + 1);
  }
  for (const {number, chorus, phrase, tokens} of sungLines) {
    if (chorus && hookLines.get(phrase) > 1) continue;
    for (const token of tokens) {
      if (!occurrences.has(token)) occurrences.set(token, []);
      occurrences.get(token).push(number);
    }
  }
  const repeatedWords = [...occurrences]
    .filter(([, lines]) => lines.length > 1)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 20)
    .map(([word, lines]) => ({word, uses: lines.length, lines: [...new Set(lines)]}));
  const previous = new Map();
  for (const lyric of catalogue || []) {
    const tokens = new Set(words(lyric.split("\n").filter(line => !SECTION.test(line)).join("\n")));
    for (const word of tokens) previous.set(word, (previous.get(word) || 0) + 1);
  }
  const catalogueOverlap = [...previous]
    .filter(([word, songs]) => songs >= 2 && (!sungLines.length || occurrences.has(word)))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([word, songs]) => ({word, earlier_lyrics: songs}));
  return {repeated_words: repeatedWords, earlier_lyrics_examined: catalogue?.length ?? null, earlier_lyric_word_use: catalogueOverlap};
}

export function lyricStageDirection(agent, manuscript, catalogue) {
  const instructions = {
    writing_author: "Use the earlier-lyric counts as drafting cues. Give this song details, actions and consequences of its own. Read the whole draft through in natural sung phrases before returning it.",
    writing_critic: "Quote the actual nearby collisions and repeated images across sections. Say where the lyric stops moving and where a purposeful return adds something.",
    writing_editor: "Propose targeted repairs that make actions and stakes clearer. A common material, sound or action can carry a detail the listener already understands.",
    language_auditor: "Check word and image recurrence, including different words for the same thing. Mark crowded stresses, consonants, awkward breath or dated and regional wording that clouds first-listen meaning.",
    writing_synthesizer: "Use the exact failed version and its review findings. Change what happens in a stagnant section. Use ordinary sung phrases and keep the meaningful hooks and creator-required lines.",
    writing_proofreader: "Read the whole lyric in sequence. Check cadence, breath and stresses across lines, plain first-listen meaning, and the ending of each section into the next.",
    writing_reviewer: "Check the exact draft for word repetition, repeated imagery, sung flow and register. Fill all four lyric checks, citing the affected lines and the needed fix for every repair. A refrain can earn its return through changed speaker, stakes or feeling. Explain deliberate repetition where it matters. Preserve exact wording the creator chose."
  }[agent];
  if (!instructions) return "";
  return "\n\nLYRIC WORD CHOICE AND SUNG FLOW. " + instructions +
    " Look for crowded naming beats and image families, even when no word repeats. Plain English should travel across regions while keeping meaningful voice and character. Word counts are clues. Judge intent and singability against the actual lines. Line numbers include section headings and blank lines. A null earlier-lyrics count means the catalogue was unavailable.\n" +
    JSON.stringify(lyricEvidence(manuscript, catalogue));
}

export function hasLyricRepairs(checks) {
  return Object.keys(CHECKS).some(key => checks?.[key]?.status === "repair");
}

export function lyricReviewResult(stage) {
  const checks = {};
  const repairNotes = [];
  for (const [key, label] of Object.entries(CHECKS)) {
    const item = stage.lyric_checks?.[key];
    if (!["clear", "repair"].includes(item?.status) || typeof item?.finding !== "string" || !item.finding.trim()) {
      throw Error("Lyric review lacks evidence for " + label.toLowerCase());
    }
    checks[key] = {status: item.status, finding: item.finding.trim()};
    if (item.status === "repair") repairNotes.push(label + ": " + checks[key].finding);
  }
  return {
    verdict: repairNotes.length ? "REPAIR" : stage.verdict,
    findings: [stage.findings, ...repairNotes].join("\n"),
    checks
  };
}
