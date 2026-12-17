import { maskComments, parseAlFile } from "./alParser";
import { normalizeName } from "./analyzer";
import { IntegrationEventInfo, ObjectInfo } from "./model";

interface Token {
  text: string;
  name: string;
  offset: number;
  end: number;
}

interface Routine {
  object: ObjectInfo;
  name: string;
  tokens: Token[];
  declaration: number;
  body: number;
  end: number;
  variables: Map<string, { kind: string; name: string }>;
  subscriber?: string[];
}

interface CallTarget {
  object: ObjectInfo;
  matching: Routine[];
  event?: string;
  kind?: "Integration Event" | "Business Event" | "External Business Event";
}

export interface TimelineEntry {
  kind: "Integration Event" | "Business Event" | "External Business Event";
  name: string;
  object: ObjectInfo;
  line: number;
  callSite?: ObjectInfo;
  context: string[];
  detail?: IntegrationEventInfo;
}

export interface EventTimeline {
  object: ObjectInfo;
  procedure: string;
  startLine: number;
  entries: TimelineEntry[];
  warnings: string[];
}

export function isTimelineSource(languageId: string, documentPath: string): boolean {
  return languageId === "al" || /\.(?:al|dal)$/i.test(documentPath);
}

export function bindTimelineSource(
  objects: ObjectInfo[], sourcePath: string, content: string, objectKey?: string,
): ObjectInfo[] {
  const declarations = parseAlFile({
    path: sourcePath, content, sourceType: "package", packageName: "Timeline",
  }, { name: "Timeline", path: sourcePath });
  if (!declarations.length) throw new Error("The selected document does not contain a readable AL object declaration.");
  const preferred = objectKey ? objects.find((object) => object.key === objectKey) : undefined;
  const owners = declarations.map((declaration) => {
    let candidates = objects.filter((object) => object.kind === declaration.kind && object.id === declaration.id &&
      normalizeName(object.name) === normalizeName(declaration.name));
    if (preferred) candidates = candidates.filter((object) => object.packageName === preferred.packageName &&
      object.key.slice(0, -(`:${object.kind}:${object.id}`).length) === preferred.key.slice(0, -(`:${preferred.kind}:${preferred.id}`).length));
    if (candidates.length > 1) {
      const sourceMatches = candidates.filter((object) =>
        object.sourceText.replace(/\r\n/g, "\n").trim() === declaration.sourceText.replace(/\r\n/g, "\n").trim());
      if (sourceMatches.length === 1) candidates = sourceMatches;
    }
    if (candidates.length !== 1) {
      throw new Error(`${declaration.name}: ${candidates.length ? "multiple analyzed packages match this source" : "the source object is not in the analyzed workspace or .alpackages"}. Open its source through BC Explorer to identify the package.`);
    }
    return candidates[0];
  });
  const owner = owners[0];
  const id = owner.key.slice(0, -(`:${owner.kind}:${owner.id}`).length);
  if (owners.some((object) => object.key.slice(0, -(`:${object.kind}:${object.id}`).length) !== id)) {
    throw new Error("The selected source contains objects from multiple packages; its package identity is ambiguous.");
  }
  const parsed = parseAlFile({
    path: sourcePath, content, sourceType: owner.sourceType, packageName: owner.packageName,
  }, { id, name: owner.packageName, path: sourcePath });
  const replaced = new Set(parsed.map((object) => object.key));
  return [...objects.filter((object) => !replaced.has(object.key)), ...parsed];
}

function tokenize(source: string): Token[] {
  return [...maskComments(source).matchAll(/"(?:[^"]|"")*"|'(?:[^']|'')*'|[A-Za-z_][\w]*|\d+|::|:=|<>|<=|>=|[^\s]/g)].map((match) => ({
    text: match[0], name: normalizeName(match[0]),
    offset: match.index!, end: match.index! + match[0].length,
  }));
}

function closing(tokens: Token[], start: number, open = "(", close = ")"): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    if (tokens[index].text === open) depth++;
    if (tokens[index].text === close && --depth === 0) return index;
  }
  return -1;
}

function variables(tokens: Token[]): Map<string, { kind: string; name: string }> {
  const result = new Map<string, { kind: string; name: string }>();
  for (let index = 0; index + 3 < tokens.length; index++) {
    if (tokens[index + 1].text !== ":" ||
        !["codeunit", "record", "page", "report", "query", "xmlport"].includes(tokens[index + 2].name)) continue;
    let target = index + 3;
    if (tokens[target].name === "temporary") target++;
    if (tokens[target]) result.set(tokens[index].name, { kind: tokens[index + 2].name === "record" ? "table" : tokens[index + 2].name, name: tokens[target].name });
  }
  return result;
}

function readRoutines(object: ObjectInfo): Routine[] {
  const tokens = tokenize(object.sourceText);
  const routines: Routine[] = [];
  const globalTokens: Token[] = [];
  let previousEnd = 0;
  for (let index = 0; index < tokens.length; index++) {
    if (!["procedure", "trigger"].includes(word(tokens[index])) || tokens[index + 2]?.text !== "(") continue;
    const signatureEnd = closing(tokens, index + 2);
    if (signatureEnd < 0) continue;
    let body = signatureEnd + 1;
    while (body < tokens.length && !["begin", "procedure", "trigger"].includes(word(tokens[body])) && tokens[body].text !== "}") body++;
    if (word(tokens[body]) !== "begin") continue;
    let depth = 1;
    let end = body + 1;
    for (; end < tokens.length; end++) {
      if (["begin", "case"].includes(word(tokens[end]))) depth++;
      if (word(tokens[end]) === "end" && --depth === 0) break;
    }
    if (depth !== 0) continue;
    globalTokens.push(...tokens.slice(previousEnd, index));
    const attributes = tokens.slice(previousEnd, index);
    let subscriber: string[] | undefined;
    const attributeStart = attributes.findIndex((token) => token.name === "eventsubscriber" && !token.text.startsWith("'"));
    if (attributeStart >= 0) {
      const args: string[] = [];
      let argument = "";
      for (let cursor = attributeStart + 2; cursor < attributes.length && attributes[cursor].text !== ")"; cursor++) {
        if (attributes[cursor].text === ",") { args.push(argument); argument = ""; }
        else argument += attributes[cursor].text;
      }
      args.push(argument);
      subscriber = args;
    }
    routines.push({
      object, name: tokens[index + 1].name, tokens,
      declaration: index, body, end,
      variables: variables(tokens.slice(index + 2, body)),
      subscriber,
    });
    index = end;
    previousEnd = end + 1;
  }
  globalTokens.push(...tokens.slice(previousEnd));
  const globals = variables(globalTokens);
  for (const routine of routines) routine.variables = new Map([...globals, ...routine.variables]);
  return routines;
}

function lineAt(object: ObjectInfo, offset: number): number {
  return object.line + (object.sourceText.slice(0, offset).match(/\n/g)?.length ?? 0);
}

function word(token: Token | undefined): string {
  return token?.text.toLowerCase() ?? "";
}

const platformCalls = new Set([
  "onvalidate", "oninsert", "onmodify", "ondelete", "onrename",
  "setfilter", "setrange", "getfilter", "getfilters", "setview", "getview",
  "setcurrentkey", "setloadfields", "addloadfields", "setautocalcfields",
  "find", "findfirst", "findlast", "findset", "get", "next", "count", "isempty",
  "init", "reset", "validate", "testfield", "fieldno", "fieldname", "tablename",
  "recordid", "getposition", "setposition", "copy", "copyfilters", "transferfields",
  "calcfields", "calcsums", "insert", "modify", "modifyall", "delete", "deleteall",
  "rename", "locktable", "readisolation", "changecompany",
  "message", "error", "confirm", "strsubstno", "format", "evaluate",
  "copystr", "strlen", "uppercase", "lowercase", "delchr", "selectstr",
  "round", "abs", "min", "max", "workdate", "today", "time", "currentdatetime",
  "createguid", "isnullguid", "clearguid", "clear", "clearall", "commit",
]);

export function createEventTimeline(
  objects: ObjectInfo[], sourcePath: string, line: number, character = 0,
): EventTimeline {
  const routines = objects.flatMap(readRoutines);
  let selected = routines.filter((routine) =>
    routine.object.sourcePath === sourcePath &&
    line >= lineAt(routine.object, routine.tokens[routine.declaration].offset) &&
    line <= lineAt(routine.object, routine.tokens[routine.end].end),
  );
  if (selected.length > 1) {
    selected = selected.filter((routine) => {
      const sourceLines = routine.object.sourceText.split("\n");
      const offset = sourceLines.slice(0, line - routine.object.line).reduce((sum, value) => sum + value.length + 1, 0) + character;
      return offset >= routine.tokens[routine.declaration].offset && offset <= routine.tokens[routine.end].end;
    });
  }
  if (selected.length !== 1) throw new Error("Place the cursor inside a procedure or trigger with readable AL source.");
  const start = selected[0];
  const lines = start.object.sourceText.split("\n");
  const relativeLine = line - start.object.line;
  const startOffset = lines.slice(0, relativeLine).reduce((sum, value) => sum + value.length + 1, 0) + character;
  const result: EventTimeline = { object: start.object, procedure: start.name, startLine: line, entries: [], warnings: [] };
  const seenWarnings = new Set<string>();
  const warning = (text: string, required = false): void => {
    if (seenWarnings.has(text)) return;
    seenWarnings.add(text);
    if (required || result.warnings.length < 200) result.warnings.push(text);
    else if (result.warnings.length === 200) result.warnings.push("Additional coverage warnings were omitted.");
  };
  const active = new Set<Routine>();
  let operations = 0;
  let exhausted = false;

  const emit = (entry: TimelineEntry): void => {
    if (result.entries.length >= 500) {
      exhausted = true;
      warning("Timeline truncated at 500 entries; further events may be missing.", true);
    } else result.entries.push(entry);
  };
  const unresolved = (routine: Routine, token: Token, context: string[], reason: string): void => {
    warning(`Unresolved at ${routine.object.name}.${routine.name}:${lineAt(routine.object, token.offset)}: ${reason}${context.length ? " [" + context.join("; ") + "]" : ""}`);
  };
  const targetObjects = (routine: Routine, qualifier?: string): ObjectInfo[] => {
    if (!qualifier) return [routine.object];
    let binding = routine.variables.get(qualifier);
    if (qualifier === "rec" || qualifier === "xrec") {
      const table = routine.object.kind === "table" ? routine.object.name :
        routine.object.properties.SourceTable ?? (routine.object.kind === "tableextension" ? routine.object.properties.Extends : undefined);
      if (table) binding = { kind: "table", name: normalizeName(table) };
    }
    if (!binding) return [];
    return objects.filter((object) => object.kind === binding.kind &&
      (normalizeName(object.name) === binding.name || object.id === binding.name));
  };

  const follow = (routine: Routine, token: Token, qualifier: string | undefined, context: string[], depth: number): void => {
    const owners = targetObjects(routine, qualifier);
    const candidates = owners.flatMap<CallTarget>((object) => {
      const integration = object.integrationEvents.find((name) => normalizeName(name) === token.name);
      const business = object.businessEvents?.find((name) => normalizeName(name) === token.name);
      const external = object.externalBusinessEvents?.find((name) => normalizeName(name) === token.name);
      const matching = routines.filter((item) => item.object.key === object.key && item.name === token.name);
      if (integration || business || external) return [{
        object, event: integration ?? business ?? external!,
        kind: integration ? "Integration Event" : business ? "Business Event" : "External Business Event", matching,
      }];
      if (matching.length || object.procedures.some((name) => normalizeName(name) === token.name)) return [{ object, matching }];
      return [];
    });
    if (candidates.length !== 1) {
      if (!candidates.length && platformCalls.has(token.name)) return;
      unresolved(routine, token, context, `${qualifier ? qualifier + "." : ""}${token.text}: ${candidates.length ? "ambiguous target" : "unresolved, dynamic, or platform call"}; events inside it are unknown`);
      return;
    }
    const candidate = candidates[0];
    const callContext = [...context, `${routine.object.name}.${routine.name} → ${candidate.object.name}.${token.text}`];
    if (candidate.event && candidate.kind) {
      const details = candidate.kind === "Integration Event" ? candidate.object.integrationEventDetails :
        candidate.kind === "Business Event" ? candidate.object.businessEventDetails : candidate.object.externalBusinessEventDetails;
      emit({ kind: candidate.kind, name: candidate.event, object: candidate.object,
        line: lineAt(routine.object, token.offset), callSite: routine.object,
        context: [...context, `Raised at ${routine.object.name}:${lineAt(routine.object, token.offset)}`],
        detail: details?.find((item) => normalizeName(item.name) === token.name) });
      if (candidate.kind === "External Business Event") {
        warning("External Business Event publication is shown at the publisher call; external delivery and consumer execution order are not inferred.");
        return;
      }
      const subscribers = routines.filter((item) => {
        const args = item.subscriber;
        if (!args || args.length < 3) return false;
        const kind = args[0].split("::").pop()?.toLowerCase();
        const owner = normalizeName(args[1].split("::").pop() ?? "");
        return kind === candidate.object.kind && (owner === normalizeName(candidate.object.name) || owner === candidate.object.id) &&
          normalizeName(args[2]) === token.name;
      });
      if (subscribers.length) {
        warning("Subscriber execution order is unspecified. Subscriber paths are alternatives in display order, not a runtime ordering guarantee.");
        for (const subscriber of subscribers) {
          walk(subscriber, [...callContext, `Subscriber ${subscriber.object.name}.${subscriber.name}; unknown order and binding/skip conditions`], depth + 1);
        }
      }
      warning("Only subscribers with available source are followed; bindings, isolated events, errors, and external subscribers can change execution.");
      return;
    }
    if (candidate.matching.length !== 1) {
      unresolved(routine, token, context, `${candidate.object.name}.${token.text}: ${candidate.matching.length ? "overloaded procedure" : "source body unavailable"}; events inside it are unknown`);
      return;
    }
    walk(candidate.matching[0], callContext, depth + 1);
  };

  const ignoredCalls = new Set(["if", "while", "for", "foreach", "case", "exit", "with"]);
  const expression = (routine: Routine, from: number, to: number, context: string[], depth: number, cutoff: number): void => {
    const tokens = routine.tokens;
    if (tokens.slice(from, to).some((token) => ["and", "or"].includes(word(token)))) {
      context = [...context, "Conditional/short-circuit expression; call evaluation order is not established"];
    }
    for (let cursor = from; cursor < to && !exhausted; cursor++) {
      if (tokens[cursor + 1]?.text !== "(" || !/^(?:"|[A-Za-z_])/.test(tokens[cursor].text) || ignoredCalls.has(word(tokens[cursor]))) continue;
      if (++operations > 10000) { exhausted = true; warning("Trace stopped at the analysis work limit; further events may be missing.", true); break; }
      const close = closing(tokens, cursor + 1);
      if (close < 0 || close >= to) continue;
      const argumentContext = tokens.slice(cursor + 2, close).some((token, index, all) => all[index + 1]?.text === "(")
        ? [...context, "Argument evaluation order is not established"] : context;
      expression(routine, cursor + 2, close, argumentContext, depth, cutoff);
      if (tokens[close].end > cutoff) {
        const qualifier = tokens[cursor - 1]?.text === "." ? tokens[cursor - 2]?.name : undefined;
        const chained = tokens[cursor - 3]?.text === "." || tokens[cursor - 3]?.text === "::";
        if (chained || tokens[cursor - 1]?.text === "::") {
          if (!platformCalls.has(tokens[cursor].name)) unresolved(routine, tokens[cursor], context, `${tokens[cursor].text}: chained or static dispatch is unresolved; events inside it are unknown`);
        }
        else follow(routine, tokens[cursor], qualifier, context, depth);
      }
      cursor = close;
    }
  };

  const walk = (routine: Routine, context: string[], depth: number, cutoff = -1): void => {
    if (exhausted) return;
    if (active.has(routine) || depth > 24) {
      unresolved(routine, routine.tokens[routine.declaration], context, active.has(routine) ? "Recursive call stopped; repeated events may be missing" : "Maximum call depth reached; further events are unknown");
      return;
    }
    active.add(routine);
    const tokens = routine.tokens;
    let cursor = routine.body;
    let suppress = false;
    let syntaxDepth = 0;
    const until = (word: string): number => {
      let next = cursor;
      while (next < routine.end && tokens[next].text.toLowerCase() !== word) {
        if (tokens[next].text === "(") { const end = closing(tokens, next); if (end >= 0) { next = end + 1; continue; } }
        next++;
      }
      return next;
    };
    const statement = (labels: string[]): boolean => {
      if (syntaxDepth >= 128) {
        exhausted = true;
        warning("Trace stopped at the statement nesting limit; further events may be missing.");
        return false;
      }
      syntaxDepth++;
      try {
        return parseStatement(labels);
      } finally {
        syntaxDepth--;
      }
    };
    const parseStatement = (labels: string[]): boolean => {
      if (cursor >= routine.end || exhausted) return false;
      if (++operations > 10000) { exhausted = true; warning("Trace stopped at the analysis work limit; further events may be missing.", true); return false; }
      const first = cursor;
      const keyword = word(tokens[cursor]);
      if (keyword === "begin") {
        cursor++;
        let terminal = false;
        let uncertainReachability = false;
        while (cursor < routine.end && word(tokens[cursor]) !== "end") {
          const before = cursor;
          const previousSuppress = suppress;
          suppress ||= terminal;
          const control = ["if", "case", "while", "for", "foreach", "repeat"].includes(word(tokens[cursor]));
          const ended = statement(uncertainReachability ? [...labels, "Reachability/order depends on preceding branches or loops"] : labels);
          suppress = previousSuppress;
          if (ended) terminal = true;
          uncertainReachability ||= control;
          if (cursor === before) cursor++;
        }
        if (word(tokens[cursor]) === "end") cursor++;
        if (tokens[cursor]?.text === ";") cursor++;
        return terminal;
      }
      if (keyword === "if") {
        cursor++;
        const then = until("then");
        if (!suppress) expression(routine, cursor, then, labels, depth, cutoff);
        const condition = tokens.slice(cursor, then).map((token) => token.text).join(" ");
        cursor = then + 1;
        const left = statement([...labels, `Conditional: if ${condition}`]);
        let right = false;
        if (word(tokens[cursor]) === "else") { cursor++; right = statement([...labels, `Alternative: else of ${condition}`]); }
        return left && right;
      }
      if (["while", "for", "foreach", "with"].includes(keyword)) {
        cursor++;
        const body = until("do");
        if (!suppress) expression(routine, cursor, body, [...labels, `${keyword} condition/header; evaluation may repeat`], depth, cutoff);
        cursor = body + 1;
        if (keyword === "with") {
          warning("WITH scope is not resolved; calls in that scope may be ambiguous.");
          statement([...labels, "WITH scope unresolved"]);
        } else statement([...labels, `Repeated/conditional: ${keyword} loop; iteration count unknown`]);
        return false;
      }
      if (keyword === "repeat") {
        cursor++;
        const loop = [...labels, "Repeated: repeat loop; iteration count unknown"];
        let terminal = false;
        while (cursor < routine.end && word(tokens[cursor]) !== "until" && !exhausted) {
          const before = cursor;
          const previousSuppress = suppress;
          suppress ||= terminal;
          const ended = statement(loop);
          terminal ||= ended;
          suppress = previousSuppress;
          if (cursor === before) cursor++;
        }
        if (word(tokens[cursor]) === "until") cursor++;
        const end = until(";");
        if (!suppress) expression(routine, cursor, end, loop, depth, cutoff);
        cursor = end + 1;
        return false;
      }
      if (keyword === "case") {
        cursor++;
        const of = until("of");
        if (!suppress) expression(routine, cursor, of, labels, depth, cutoff);
        cursor = of + 1;
        while (cursor < routine.end && word(tokens[cursor]) !== "end" && !exhausted) {
          if (word(tokens[cursor]) === "else") {
            cursor++;
            while (cursor < routine.end && word(tokens[cursor]) !== "end" && !exhausted) {
              const before = cursor;
              statement([...labels, "Alternative: case else"]);
              if (cursor === before) cursor++;
            }
          } else {
            const colon = until(":");
            if (colon >= routine.end) break;
            const branch = tokens.slice(cursor, colon).map((token) => token.text).join(" ");
            cursor = colon + 1;
            statement([...labels, `Alternative: case ${branch}`]);
          }
        }
        if (word(tokens[cursor]) === "end") cursor++;
        if (tokens[cursor]?.text === ";") cursor++;
        return false;
      }
      let end = cursor;
      while (end < routine.end && ![";", "end", "else", "until"].includes(word(tokens[end]))) {
        if (tokens[end].text === "(") { const close = closing(tokens, end); if (close >= 0) { end = close + 1; continue; } }
        end++;
      }
      if (!suppress) expression(routine, first, end, labels, depth, cutoff);
      const bareCall = end - first === 1 ? tokens[first] :
        end - first === 3 && tokens[first + 1].text === "." ? tokens[first + 2] : undefined;
      if (!suppress && bareCall && !["exit", "break", "continue"].includes(keyword) &&
          /^(?:"|[A-Za-z_])/.test(bareCall.text) && bareCall.end >= cutoff) {
        follow(routine, bareCall, end - first === 3 ? tokens[first].name : undefined, labels, depth);
      }
      cursor = end;
      if (tokens[cursor]?.text === ";") cursor++;
      const terminal = ["exit", "error", "break", "continue"].includes(keyword) && tokens[first].end >= cutoff;
      return terminal;
    };
    statement(context);
    active.delete(routine);
  };

  walk(start, [], 0, startOffset);
  warning("This is a static possible-path timeline, not an observed runtime trace. Branches are displayed in source order and are not all executed.", true);
  warning("Implicit table/page triggers, dynamic dispatch, runtime errors, subscriber mutations, and symbol-only dependencies can introduce or suppress events.", true);
  warning("Platform calls and stock triggers are omitted from the event timeline. Only IntegrationEvent, BusinessEvent and ExternalBusinessEvent publishers are listed; implicit platform trigger execution is not simulated.", true);
  return result;
}

export function createEventTimelineMarkdown(timeline: EventTimeline): string {
  const escape = (value: string): string => value.replace(/[\\`*_{}[\]<>|]/g, "\\$&").replace(/\r?\n/g, " ");
  const lines = [
    "# Event Documentation", "",
    `Starting at **${escape(timeline.object.name)}.${escape(timeline.procedure)}**, line ${timeline.startLine}.`,
    `Source: ${escape(timeline.object.sourcePath)}`, "",
    "**Display order is not a guaranteed runtime firing order.** Alternative branches, loops and subscribers are explicitly labeled.", "",
  ];
  if (!timeline.entries.length) lines.push("No event publisher calls were resolved in the remaining source.", "");
  for (const [index, entry] of timeline.entries.entries()) {
    lines.push(`## ${index + 1}. ${entry.kind}: ${escape(entry.name)}`, "",
      `Publisher/object: **${escape(entry.object.name)}** · ${escape(entry.object.packageName)}`,
      `Call/source location: ${escape((entry.callSite ?? entry.object).sourcePath)}:${entry.line}`, "");
    if (entry.context.length) lines.push(...entry.context.map((context) => `- ${escape(context)}`), "");
    if (entry.detail) {
      const detail = entry.detail;
      lines.push(`Publisher definition: ${escape(entry.object.sourcePath)}:${detail.line}`, "");
      if (detail.comment) lines.push(`Documentation: ${escape(detail.comment)}`, "");
      lines.push(`Declaration: ${escape(detail.definition)}`, "");
      if (detail.parameters.length) lines.push("Parameters:", ...detail.parameters.map((parameter) =>
        `- ${parameter.byReference ? "var " : ""}${escape(parameter.name)}: ${escape(parameter.type)}`), "");
      if (detail.attributeArguments.length) lines.push(`Attribute arguments: ${detail.attributeArguments.map(escape).join(", ")}`, "");
    } else lines.push("Publisher documentation/signature is not available in the analyzed source or symbols.", "");
  }
  lines.push("## Coverage and ordering limitations", "", ...timeline.warnings.map((text) => `- ${escape(text)}`), "");
  return lines.join("\n");
}
