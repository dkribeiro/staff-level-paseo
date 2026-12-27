// Hides secrets in a command line before it is stored. When in doubt it hides too much: a masked
// word costs a little readability, a stored password cannot be taken back.

import { ansiQuoteEnd, baseName, parenthesisEnd, plain, readShell, type Command, type Range, type Shell } from "./spend-shell.ts";

const MASK = "***";
const MAX_COMMAND = 100_000;
const CUT = " … (cut)";
/** How far back a cut looks for the start of the word that it goes through. */
const MAX_LAST_WORD = 4_000;

const ALWAYS_SECRET = new Set([
  "token", "tokens", "secret", "secrets", "password", "passwords", "passwd", "pwd", "passphrase", "passcode", "apikey",
  "apikeys", "authorization", "credential", "credentials", "cookie", "cookies", "bearer", "jwt",
]);
/** Secret only as the last word of a name: "sshpass" and "auth" are, "auth-type" is not. */
const SECRET_AT_THE_END = new Set(["pass", "pw", "auth", "key", "keys", "pat", "pin", "otp", "sig", "signature", "creds", "passin", "passout"]);
/** "TOKEN_FILE" names a file and "token-url" an address, not the secret itself. */
const NOT_THE_SECRET = new Set([
  "file", "path", "dir", "url", "uri", "endpoint", "name", "type", "ttl", "expiry", "expires", "limit", "count", "stdin", "env", "helper",
]);
/** What a name can have after its real last word: API_KEY_PROD, PRIVATE_KEY_B64. */
const NAME_ENDINGS = new Set([
  "prod", "production", "dev", "development", "stage", "staging", "test", "testing", "live", "sandbox", "preview", "qa", "uat", "ci",
  "local", "default", "old", "new", "prev", "previous", "next", "backup", "b64", "base64", "hex",
]);
/** "API_KEY_ACME": a key of this kind is secret, whatever comes after it. */
const KEY_KINDS = new Set(["api", "private", "secret", "access", "signing", "encryption", "master", "service", "deploy", "account"]);
const MAX_NAME = 200;
const ORDINARY_KEYS = new Set(["primary", "foreign", "sort", "partition", "public", "cache", "group"]);
const GLUED_SECRET = /(?:password|passwd|token|secret|apikey|passphrase|storepass|keypass|requirepass|masterauth)$/;
const TOKEN_LIMIT = /(?:max|min|num|total|input|output|cached|context|budget)[a-z]*[_-]?tokens?$/i;
const WHOLE_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const KNOWN_TOKENS = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_\w{20,}/g,
  /\bglpat-[\w-]{16,}/g,
  /\bsk-[\w-]{16,}/g,
  /\b[sr]k_(?:live|test)_\w{10,}/g,
  /\bxox[a-z]-[\w-]{10,}/g,
  /\bA(?:KIA|SIA)[A-Z0-9]{16}\b/g,
  /\bAIza[\w-]{30,}/g,
  /\b(?:npm|hf)_[A-Za-z0-9]{20,}/g,
  /\beyJ[\w-]{20,}(?:\.[\w-]+)*/g,
];
/** Addresses that let anyone who has them send messages. */
const SECRET_ADDRESSES = [
  /(\bhooks\.slack\.com\/(?:services|workflows|triggers)\/)(?!\$)[^\s"'`\\]+/g,
  /(\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)(?!\$)[^\s"'`\\]+/g,
  /(\bapi\.telegram\.org\/(?:file\/)?bot)(?!\$)[^\s"'`\\/]+/g,
];
/** Up to the quote around the password, which can be written inside a quoted text of the shell. */
const SQL_PASSWORD = /\b(?:identified\s+(?:with\s+\S{1,80}\s+)?(?:by|as)(?:\s+password)?|(?:create|alter)\s+(?:user|role|login)\b[^;]{0,200}?\bpassword)\s+('\\''|'"'"'|\\*["'])/gi;
const URL_LOGIN = /:\/\/([^\s"'/?#]*)@/g;
/** A cut can take away the `@` that shows that this is a login. */
const LOGIN_WITHOUT_END = /:\/\/[^\s"'/?#]*$/;
const BEARER = /\bbearer\s+(?!\$)[^\s"'\\]{6,}/gi;
const BASIC = /\bbasic\s+(?=[A-Za-z0-9+/]*[0-9=])[A-Za-z0-9+/]{8,}={0,2}/gi;

const NAME = /(?<![\w.-])(-{0,2})([A-Za-z_][\w.-]*)/g;
const AFTER_ASSIGNMENT = /(?:\\*["'])?\]?\s*\+?=(?![=>~])\s*/y;
const AFTER_COLON = /(\\*["'])?(\s*):(?!\/\/)(\s*)/y;
const HEADER_VALUE = /(?:[^"'\\\r\n]|\\(?!\\*["']))*/y;
const AFTER_FLAG = /(?:\s|\\\r?\n)+(?!--)/y;
/** Upload tickets and signed links have ordinary names, and values nobody types by hand. */
const RANDOM_VALUE = /["']?([\w+=.~-]{32,64})/y;
const VARIABLE = /^["']?(?:(?:bearer|basic|token)\s+)?(?:\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})[:%,]?)+["']?$/i;
/** What a command prints is not in the command line, unless it is `echo`. */
const COMMAND_OUTPUT = /["']?(?:(?:bearer|basic|token)\s+)?(?:\$\(|`)\s*(?!\s|echo\b|printf\b)/iy;

/** When the value of an option is secret: always, or when it has this in it. */
type SecretIn = true | RegExp;

interface Program {
  name: RegExp;
  short: Readonly<Record<string, SecretIn>>;
  /** The other short options with a value, for a program whose short options can be joined: `-sSo file`. */
  shortWithValue?: string;
  /** The value is only in the same word, or only in the next one. Without this, both are read. */
  value?: "joined" | "next";
  long?: Readonly<Record<string, SecretIn>>;
  /** The word that has the secret after it. */
  wordBefore?: RegExp;
}

const LOGIN: Program = { name: /^login$/, short: { p: true } };
const CURL_COOKIE = /=/;
const CERTIFICATE_PASSWORD = /[^:]:[^:/\\]/;
/** Only options whose names do not say that they are secret. */
const PROGRAMS: readonly Program[] = [
  {
    name: /^curl$/,
    short: { u: true, U: true, b: CURL_COOKIE, E: CERTIFICATE_PASSWORD },
    shortWithValue: "AcCdDeFhHKmoPQrTtwxXyYz",
    long: { user: true, "proxy-user": true, cookie: CURL_COOKIE, cert: CERTIFICATE_PASSWORD, "proxy-cert": CERTIFICATE_PASSWORD },
  },
  { name: /^(?:https?|xhs?)$/, short: { a: true } },
  { name: /^sshpass$/, short: { p: true } },
  { name: /^(?:mysql|mariadb)/, short: { p: true }, value: "joined" },
  { name: /^mongo/, short: { p: true } },
  { name: /^redis-cli$/, short: { a: true } },
  { name: /^(?:zip|unzip)$/, short: { P: true }, shortWithValue: "bdintxsZ" },
  { name: /^(?:7z[az]?|7zz|rar|unrar)$/, short: { p: true }, value: "joined" },
  { name: /^ssh-keygen$/, short: { N: true, P: true } },
  { name: /^openssl$/, short: { k: true, K: true }, value: "next" },
  { name: /^(?:smbclient|smbget|rpcclient|net)$/, short: { U: /%/ }, long: { user: /%/ } },
  { name: /^ldap[a-z]+$/, short: { w: true } },
  { name: /^(?:sqlcmd|bcp)$/, short: { P: true } },
  { name: /^lftp$/, short: { u: /,/ } },
  { name: /^add-(?:generic|internet)-password$/, short: { w: true } },
  { name: /^(?:unlock|create)-keychain$/, short: { p: true } },
  { name: /^user(?:add|mod)$/, short: { p: true }, shortWithValue: "bcdefgGkKRsuZ" },
  { name: /^mysqladmin$/, short: {}, wordBefore: /^password$/ },
  { name: /^ngrok$/, short: {}, wordBefore: /^authtoken$/ },
  { name: /^(?:vercel|doctl|flyctl)$/, short: { t: true } },
  // Concourse has a program with this name too, whose `-t` is the short name of a server.
  { name: /^fly$/, short: { t: /.{16}/ } },
];
const SECRET_BODY: Program = { name: /^secrets?$/, short: { b: true, v: true }, long: { body: true, value: true } };

const SECRET_READER = /--password-stdin\b|--with-token\b|--passphrase-fd\b|\bpass(?:in|out)?\s+stdin\b|\bsudo\s+(?:-\w+\s+){0,5}(?:-\w*S\b|--stdin\b)/;
const SECRET_READERS = new Set(["chpasswd", "kinit", "smbpasswd", "cryptsetup"]);
const STORES = new Set(["set", "put", "create", "add", "update", "import"]);
const PRINTS = new Set(["echo", "printf"]);
const SECRET_FILES = new Set([".netrc", "_netrc", ".pgpass", ".my.cnf", ".git-credentials", ".htpasswd"]);
const SECRET_FILE_ENDING = /\.(?:key|pem|token|secret|password)$/i;
/** With any other ending it is a source file about secrets, such as `tokens.ts`. */
const PLAIN_FILE_ENDING = /\.(?:txt|json|ya?ml|conf|cfg|ini|env|dat)$/i;
const PRINT_OPTION = /^-[neE]+$/;
const PRINT_FORMAT = /^["']?(?:%[\w.]*|\\[nrt0])+["']?$/;

function realWords(name: string): string[] {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  while (words.length > 1) {
    const last = words[words.length - 1];
    if (!NAME_ENDINGS.has(last) && !/^v?\d+$/.test(last)) break;
    words.pop();
  }
  const last = words.pop();
  if (last !== undefined) words.push(last.replace(/(?<=[a-z])\d+$/, ""));
  return words;
}

function isSecretName(fullName: string): boolean {
  const name = fullName.slice(-MAX_NAME);
  if (name === "PWD" || name === "OLDPWD") return false;
  const words = realWords(name);
  const last = words[words.length - 1];
  if (last === undefined || NOT_THE_SECRET.has(last) || TOKEN_LIMIT.test(words.join("_"))) return false;
  if (words.some((word) => ALWAYS_SECRET.has(word)) || GLUED_SECRET.test(last)) return true;
  if (last === "key" || last === "keys") return words.length > 1 && !ORDINARY_KEYS.has(words[words.length - 2]);
  // "STRIPE_SK" is a secret key. "sk" alone is a language, or a sort key.
  if (last === "sk") return words.length > 1;
  if (last !== "id" && words.some((word, index) => word === "key" && KEY_KINDS.has(words[index - 1]))) return true;
  return SECRET_AT_THE_END.has(last);
}

/** The quote that starts here, with the backslashes that escape it, or "". */
function quoteAt(text: string, start: number): string {
  let end = start;
  while (text[end] === "\\") end += 1;
  return text[end] === "'" || text[end] === '"' ? text.slice(start, end + 1) : "";
}

function closingQuote(text: string, start: number, quote: string): number {
  if (quote !== '"') {
    const end = text.indexOf(quote, start);
    return end === -1 ? text.length : end;
  }
  let index = start;
  while (index < text.length && text[index] !== quote) index += text[index] === "\\" ? 2 : 1;
  return Math.min(index, text.length);
}

/** Where the value that starts here ends. Outside quotes that is a whole shell word. */
function valueEnd(text: string, start: number, { quoted: open, limit }: Shell): number {
  const quoted = open[start] === 1;
  const until = limit[start];
  let index = start;
  while (index < until) {
    const character = text[index];
    if (!quoted && character === "$" && text[index + 1] === "'") {
      index = Math.min(ansiQuoteEnd(text, index + 2, until) + 1, until);
      continue;
    }
    if (character === "$" && text[index + 1] === "(") {
      index = parenthesisEnd(text, index + 2, until);
      continue;
    }
    if (character === "`") {
      // It closes a text such as `app?token=x`, or opens a command whose output is not here.
      if (matchAt(COMMAND_OUTPUT, text, index)) return index;
      const end = text.indexOf("`", index + 1);
      index = end === -1 || end >= until ? until : end + 1;
      continue;
    }
    const quote = character === "\\" && !quoted ? "" : quoteAt(text, index);
    if (quote) {
      const closes = open[index] === 1 && open[index + quote.length] === 0;
      if (quoted && (index > start || closes)) return index;
      index = Math.min(closingQuote(text, index + quote.length, quote) + quote.length, until);
      if (quoted) return index;
    } else if (character === "\\") {
      index += 2;
    } else if (/\s/.test(character) || (!quoted && ";|()<>".includes(character))) {
      return index;
    } else if (character === "&" && /^&(?:$|[&\s]|[\w.%-]+=)/.test(text.slice(index, index + 80))) {
      return index;
    } else {
      index += 1;
    }
  }
  return Math.min(index, until);
}

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

/** `name: value`, as in a header, JSON or YAML. */
function colonSecret(text: string, nameStart: number, name: string, colon: RegExpExecArray, shell: Shell): Range {
  const start = colon.index + colon[0].length;
  const [, closingNameQuote, , space] = colon;
  const before = /\\*["']$/.exec(text.slice(Math.max(0, nameStart - 8), nameStart))?.[0] ?? "";
  if (!closingNameQuote && before) {
    const ansi = before === "'" && text[nameStart - 2] === "$";
    return { start, end: ansi ? ansiQuoteEnd(text, start) : closingQuote(text, start, before) };
  }
  if (WHOLE_HEADERS.has(name.toLowerCase()) && !closingNameQuote && (space || shell.quoted[nameStart] === 1)) {
    return { start, end: start + (matchAt(HEADER_VALUE, text, start)?.[0].length ?? 0) };
  }
  const quote = quoteAt(text, start);
  if (quote) return { start: start + quote.length, end: closingQuote(text, start + quote.length, quote) };
  return { start, end: valueEnd(text, start, shell) };
}

/** Whether this names a value, such as `$TOKEN`, and does not have it. */
function isReadable(text: string, { start, end }: Range): boolean {
  return matchAt(COMMAND_OUTPUT, text, start) !== null || (end - start < MAX_NAME && VARIABLE.test(text.slice(start, end)));
}

/** The value of a name in a quoted text goes on when the shell word does: `'X-Token: '"$TOKEN"`. */
function withRestOfWord(text: string, nameStart: number, value: Range, shell: Shell): Range {
  const { start, end } = value;
  const isClosingQuote = shell.quoted[nameStart] === 1 && shell.quoted[end] === 1 && shell.quoted[end + 1] === 0 && /["']/.test(text[end] ?? "");
  if (!isClosingQuote) return value;
  const rest = { start: end + 1, end: valueEnd(text, end + 1, shell) };
  if (rest.end <= rest.start || isReadable(text, rest)) return value;
  return end > start ? { start, end: rest.end } : rest;
}

function looksRandom(text: string, start: number): boolean {
  const value = matchAt(RANDOM_VALUE, text, start)?.[1];
  return value !== undefined && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value);
}

function namedSecret(text: string, match: RegExpExecArray, shell: Shell): Range | null {
  const [whole, dashes, name] = match;
  const end = match.index + whole.length;
  const urlParameter = name === "key" && /[?&]/.test(text[match.index - 1] ?? "");
  const secretName = urlParameter || isSecretName(name);
  const valueAt = (start: number): Range | null =>
    matchAt(COMMAND_OUTPUT, text, start) ? null : withRestOfWord(text, match.index, { start, end: valueEnd(text, start, shell) }, shell);
  const assignment = matchAt(AFTER_ASSIGNMENT, text, end);
  if (assignment) {
    const start = end + assignment[0].length;
    return secretName || looksRandom(text, start) ? valueAt(start) : null;
  }
  if (!secretName) return null;
  const colon = matchAt(AFTER_COLON, text, end);
  if (colon) {
    if (matchAt(COMMAND_OUTPUT, text, end + colon[0].length)) return null;
    return withRestOfWord(text, match.index, colonSecret(text, match.index, name, colon, shell), shell);
  }
  const gap = dashes === "" ? null : matchAt(AFTER_FLAG, text, end);
  return gap ? valueAt(end + gap[0].length) : null;
}

function namedSecrets(text: string, shell: Shell): Range[] {
  const found: Range[] = [];
  NAME.lastIndex = 0;
  for (let match = NAME.exec(text); match; match = NAME.exec(text)) {
    const secret = namedSecret(text, match, shell);
    if (!secret || secret.end <= secret.start || isReadable(text, secret)) continue;
    found.push(secret);
    NAME.lastIndex = secret.end;
  }
  return found;
}

/** The secret in this option, or `secretNext` when its value is the next word. */
function optionSecret(word: string, program: Program): { from: number; when: SecretIn } | { secretNext: SecretIn } | null {
  const { short, shortWithValue, value, long } = program;
  const quote = /^["']/.test(word) ? 1 : 0;
  if (word.startsWith("--", quote)) {
    const equals = word.indexOf("=");
    const name = plain(word.slice(quote + 2, equals === -1 ? undefined : equals));
    const when = long && Object.hasOwn(long, name) ? long[name] : null;
    if (when === null) return null;
    return equals === -1 ? { secretNext: when } : { from: equals + 1, when };
  }
  if (word[quote] !== "-") return null;
  for (let index = quote + 1; index < word.length; index += 1) {
    const letter = word[index];
    if (Object.hasOwn(short, letter)) {
      const from = word[index + 1] === "=" ? index + 2 : index + 1;
      const rest = plain(word.slice(from));
      if (rest === "") return value === "joined" ? null : { secretNext: short[letter] };
      return value === "next" ? null : { from, when: short[letter] };
    }
    if (shortWithValue === undefined || shortWithValue.includes(letter) || !/\w/.test(letter)) return null;
  }
  return null;
}

/** `-p 8080:80` and `-p 22` are ports. */
const PORTS = /^(?:[\w.${}-]*:)*\d+(?:-\d+)?(?:\/(?:tcp|udp))?$/;
const USER_OPTION = /^(?:-[uU]|--user|--username)$/;
const USER_IN_OPTION = /^--user(?:name)?=/;
/** A short joined text is a group of options: `cp -pr`. */
const PASSWORD_OPTION = /^-p(?:$|.{4})/;
/** After `config` or `set`, a name such as `secret_access_key` or `pass` has its value as the next word. */
const SETTING_NAME = /^(?!(?:secret|token|credential)s?$)[\w.-]+$/;
const STORED_SECRET = /^(?:create-)?secrets?(?:$|\/)/;
const FILE_OPTION = /^-.*file/;

/** `-u me -p word`, side by side in any order, is a login. */
function loginPasswords(text: string, words: Range[]): Range[] {
  let hasUser = false;
  let password: Range | null = null;
  for (let index = 0; index < words.length;) {
    const { start, end } = words[index];
    const word = end - start < MAX_NAME ? plain(text.slice(start, end)) : "";
    if (!word.startsWith("-")) {
      hasUser = false;
      password = null;
      index += 1;
      continue;
    }
    const next = words[index + 1];
    const value = next && text[next.start] !== "-" ? next : null;
    const isPassword = PASSWORD_OPTION.test(word);
    const joined = isPassword && word.length > 2 ? { start: start + 2, end } : null;
    const found = joined ?? (isPassword ? value : null);
    if (found && !PORTS.test(plain(text.slice(found.start, found.end)))) password = found;
    if (USER_IN_OPTION.test(word) || (USER_OPTION.test(word) && value)) hasUser = true;
    if (hasUser && password) return [password];
    index += joined || word.includes("=") || !value ? 1 : 2;
  }
  return [];
}

/** The value in `name=value`, without the quote that closes around both. */
function valueIn(text: string, { start, end }: Range, equals: number): Range {
  const quote = text[end - 1];
  const isAroundBoth = /["']/.test(quote) && text.slice(start, start + equals).includes(quote);
  return { start: start + equals + 1, end: isAroundBoth ? end - 1 : end };
}

/** Each `name=value` that a command stores as a secret: `create secret generic x --from-literal=pw=word`. */
function storedValues(text: string, words: Range[]): Range[] {
  const texts = words.map(({ start, end }) => plain(text.slice(start, Math.min(end, start + MAX_NAME))));
  if (!texts.some((word) => STORES.has(word)) || !texts.some((word) => STORED_SECRET.test(word))) return [];
  return words.flatMap((range, index) => {
    const raw = text.slice(range.start, range.end);
    const isOption = texts[index].startsWith("-");
    const option = isOption ? texts[index] : texts[index - 1] ?? "";
    if (FILE_OPTION.test(option)) return [];
    const equals = isOption ? raw.indexOf("=", raw.indexOf("=") + 1) : raw.indexOf("=");
    return equals < 1 ? [] : [valueIn(text, range, equals)];
  });
}

/** `htpasswd -b file me word`: the option says that the password is the last word. */
function lastWordPassword(text: string, words: Range[]): Range[] {
  const texts = words.map(({ start, end }) => plain(text.slice(start, Math.min(end, start + MAX_NAME))));
  const program = texts.findIndex((word) => /passwd$/.test(baseName(word)));
  return program !== -1 && texts.slice(program + 1).some((word) => /^-[a-zA-Z]*b/.test(word)) ? words.slice(-1) : [];
}

function sqlPasswords(text: string): Range[] {
  const found: Range[] = [];
  SQL_PASSWORD.lastIndex = 0;
  for (let match = SQL_PASSWORD.exec(text); match; match = SQL_PASSWORD.exec(text)) {
    const [, quote] = match;
    const start = match.index + match[0].length;
    let end = text.indexOf(quote, start);
    // Two quotes are one in the password.
    while (end !== -1 && text.startsWith(quote, end + quote.length)) end = text.indexOf(quote, end + 2 * quote.length);
    const range = { start, end: end === -1 ? text.length : end };
    if (range.end > start && !isReadable(text, range)) found.push(range);
    SQL_PASSWORD.lastIndex = range.end;
  }
  return found;
}

function secretsByPlace(text: string, command: Command): Range[] {
  const byPlace = command.runs
    ? [loginPasswords, storedValues, lastWordPassword].flatMap((find) => find(text, command.words)).filter((range) => !isReadable(text, range))
    : [];
  return [...placedSecrets(text, command), ...byPlace];
}

/** The secrets that a command has in options and places that do not say so by their name. */
function placedSecrets(text: string, { words, runs }: Command): Range[] {
  const found: Range[] = [];
  const programs = new Set<Program>();
  let expected: SecretIn | null = null;
  let named: "no" | "name" | "value" = "no";
  let settings = false;
  let vaultLogin = false;
  let redis = false;
  let redisLogin = false;
  let subcommands = 0;
  let afterOption = false;
  const add = (range: Range, when: SecretIn = true): void => {
    if (when !== true && !when.test(text.slice(range.start, range.end))) return;
    if (!isReadable(text, range)) found.push(range);
  };
  for (const [index, range] of words.entries()) {
    const raw = text.slice(range.start, range.end);
    const word = plain(raw);
    const isOption = word.startsWith("-") && word !== "-";
    if (expected !== null) {
      const when: SecretIn = expected;
      expected = null;
      if (!word.startsWith("--")) {
        add(range, when);
        continue;
      }
    }
    if (isOption) {
      for (const program of programs) {
        const secret = optionSecret(raw, program);
        if (!secret) continue;
        if ("secretNext" in secret) expected = secret.secretNext;
        else add({ start: range.start + secret.from, end: range.end }, secret.when);
      }
      afterOption = !word.includes("=");
      if (named === "value") named = "no";
      continue;
    }
    if (redisLogin) add(range);
    if (vaultLogin && !word.includes("=") && word !== "-") {
      add(range);
      vaultLogin = false;
    }
    if (named === "value") {
      add(range);
      named = "no";
    } else if (named === "name" || (settings && SETTING_NAME.test(word))) {
      named = !word.includes("=") && isSecretName(word) ? "value" : "no";
    }
    if (word === "set" || word === "config" || word.endsWith(":set")) {
      named = "name";
      settings = runs;
    }
    // `docker compose --profile login up` has a value there, and `docker --context prod login` the subcommand.
    const next = words[index + 1];
    const isValue = afterOption && subcommands > 1 && next !== undefined && /^[a-z][a-z-]*$/.test(text.slice(next.start, next.end));
    if (word === "login" && index > 0 && !isValue) {
      programs.add(LOGIN);
      vaultLogin = baseName(plain(text.slice(words[0].start, words[0].end))) === "vault";
    }
    for (const { wordBefore } of programs) if (wordBefore?.test(word)) expected = true;
    if (redis && word.toLowerCase() === "auth") redisLogin = true;
    if (!afterOption) subcommands += 1;
    afterOption = false;
    if (word.length > MAX_NAME) continue;
    const name = baseName(word);
    if (name === "redis-cli") redis = true;
    if (SECRET_BODY.name.test(name) && subcommands > 1) programs.add(SECRET_BODY);
    for (const program of PROGRAMS) if (program.name.test(name)) programs.add(program);
  }
  return found;
}

/** Whether what this command gets on standard input is a secret. */
function readsSecret(text: string, { start, end, words }: Command): boolean {
  if (SECRET_READER.test(text.slice(start, end))) return true;
  let stores = false;
  let secret = false;
  let named = false;
  for (const range of words) {
    if (range.end - range.start > MAX_NAME) continue;
    const word = plain(text.slice(range.start, range.end));
    if (SECRET_READERS.has(baseName(word))) return true;
    if (word === "secret" || word === "secrets") secret = true;
    if (stores && isSecretName(word)) named = true;
    if (STORES.has(word)) stores = true;
  }
  return stores && (secret || named);
}

/** What `echo` or `printf` prints, unless it is only variables. */
function printed(text: string, { words }: Command): Range | null {
  const program = words.slice(0, 4).findIndex(({ start, end }) => end - start < MAX_NAME && PRINTS.has(plain(text.slice(start, end))));
  if (program === -1) return null;
  const values = words.slice(program + 1);
  while (values.length > 0 && PRINT_OPTION.test(text.slice(values[0].start, values[0].end))) values.shift();
  const isKnown = (range: Range) => isReadable(text, range) || (range.end - range.start < MAX_NAME && PRINT_FORMAT.test(text.slice(range.start, range.end)));
  if (values.every(isKnown)) return null;
  return { start: values[0].start, end: values[values.length - 1].end };
}

function isSecretFile(path: string): boolean {
  const name = baseName(plain(path));
  if (SECRET_FILES.has(name) || SECRET_FILE_ENDING.test(name)) return true;
  const title = name.replace(/^\.+/, "").replace(PLAIN_FILE_ENDING, "");
  return !title.includes(".") && isSecretName(title);
}

function givenText(text: string, { hereStrings, hereDocs }: Command): Range[] {
  const bodies = hereDocs.map(({ start, end }) => ({ start, end: end - (/\r?\n$/.exec(text.slice(Math.max(start, end - 2), end))?.[0].length ?? 0) }));
  return [...hereStrings, ...bodies].filter((range) => range.end > range.start && !isReadable(text, range));
}

function inputSecrets(text: string, { commands, pipes }: Shell, isCut: boolean): Range[] {
  const found: Range[] = [];
  if (isCut) {
    // The command that takes the secret can be in the part that is gone.
    for (const command of commands) {
      const range = printed(text, command);
      if (range) found.push(range);
      found.push(...givenText(text, command));
    }
    return found;
  }
  const readers = new Set(commands.flatMap((command, index) => (readsSecret(text, command) ? [index] : [])));
  for (const index of readers) found.push(...givenText(text, commands[index]));
  for (const command of commands) {
    if (!command.outputs.some(({ start, end }) => isSecretFile(text.slice(start, end)))) continue;
    const range = printed(text, command);
    if (range) found.push(range);
    found.push(...givenText(text, command));
  }
  const done = new Set<number>();
  for (const [from, to, receiver] of pipes) {
    if (!readers.has(receiver)) continue;
    for (let index = to; index >= from && !done.has(index); index -= 1) {
      done.add(index);
      const range = printed(text, commands[index]);
      if (range) found.push(range);
      found.push(...givenText(text, commands[index]));
    }
  }
  return found;
}

function hide(text: string, secrets: Range[]): string {
  let masked = "";
  let copied = 0;
  for (const { start, end } of secrets.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (end <= copied) continue;
    if (start >= copied) masked += text.slice(copied, start) + MASK;
    copied = end;
  }
  return masked + text.slice(copied);
}

/** The start of a command that is too long, without the word that the cut goes through. */
function startOf(command: string): string {
  const start = command.slice(0, MAX_COMMAND);
  const lastWord = /[^\s"']*$/.exec(start.slice(-MAX_LAST_WORD))?.[0].length ?? 0;
  return start.slice(0, MAX_COMMAND - lastWord).replace(LOGIN_WITHOUT_END, `://${MASK}`);
}

/** The command line without its secrets. Only the start of a very long one is kept. */
export function maskSecrets(command: string): string {
  const isCut = command.length > MAX_COMMAND;
  const masked = mask(isCut ? startOf(command) : command, isCut);
  if (!isCut && masked.length <= MAX_COMMAND) return masked;
  return masked.slice(0, MAX_COMMAND - CUT.length).trimEnd() + CUT;
}

function mask(command: string, isCut: boolean): string {
  let text = command
    .replace(PRIVATE_KEY, MASK)
    .replace(URL_LOGIN, (match, login: string, offset: number, whole: string) =>
      login.includes(":") || /https?$/i.test(whole.slice(Math.max(0, offset - 5), offset)) ? `://${MASK}@` : match);
  for (const token of KNOWN_TOKENS) text = text.replace(token, MASK);
  for (const address of SECRET_ADDRESSES) text = text.replace(address, `$1${MASK}`);
  const shell = readShell(text);
  const secrets = [
    ...sqlPasswords(text),
    ...namedSecrets(text, shell),
    ...shell.commands.flatMap((found) => secretsByPlace(text, found)),
    ...inputSecrets(text, shell, isCut),
  ];
  return hide(text, secrets).replace(BEARER, `Bearer ${MASK}`).replace(BASIC, `Basic ${MASK}`);
}
