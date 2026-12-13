// Classify the output that failed parsing, never a specific provider. Avoid
// generic JSON errors here: they can also come from files and tool results.
const output = String.raw`(?:tool calls?|function calls?|(?:tool|function)(?: call)? arguments?|(?:model|assistant|structured) output|(?:model|assistant) response|output format|(?:model )?output JSON|JSON (?:output|response))`;
const invalid =
  /^(?:malformed|invalid|unparseable|incomplete|failed to (?:parse|decode|validate)|could not parse|error parsing|unable to parse) (?:the )?/i;
const outputSubject = new RegExp('^(?:[\\w./:]+ ){0,2}' + output + '\\b', 'i');
const outputFailure = new RegExp(
  '^' +
    output +
    ' (?:is |was )?(?:malformed|invalid|not valid JSON|failed validation|does not match (?:the )?(?:expected |JSON )?schema|parse error|format error|parsing failed|validation failed|schema mismatch)\\b',
  'i',
);

export function isModelOutputError(message: string, source: 'task' | 'model' = 'task'): boolean {
  const detail = message
    .trim()
    .slice(0, 1024)
    .replace(/^(?:error:\s*|(?:400|422)\s+(?:bad request[: -]*)?)/i, '')
    .replace(/[_-]+/g, ' ');
  if (/^(?:invalid|malformed) (?:request|input|configuration|schema)\b/i.test(detail)) return false;
  if (
    /^(?:model |structured )?output (?:format|parsing|validation) (?:error|failed)\b/i.test(detail)
  )
    return true;
  if (outputFailure.test(detail)) return true;
  // Bare decoder diagnostics only identify a model failure at the stream boundary.
  if (
    source === 'model' &&
    /^(?:SyntaxError: )?(?:(?:invalid|malformed) JSON[.!]?|unexpected end of JSON input|unexpected token .{1,200} is not valid JSON|(?:failed to parse|could not parse) JSON(?: at position \d+)?)$/i.test(
      detail,
    )
  )
    return true;
  const subject = detail
    .replace(invalid, '')
    .replace(/^(?:JSON )?(?:parse|parsing|validation) error (?:in|for) /i, '');
  if (subject === detail) return false;
  const match = outputSubject.exec(subject);
  return (
    !!match &&
    !/^ (?:schema|configuration|definition|setting|parameter|request|choice|option|id|name|type|history)\b/i.test(
      subject.slice(match[0].length),
    )
  );
}
