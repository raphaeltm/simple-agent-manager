package persistence

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
)

// RedactJobOutput applies the store's filters to one output field. It omits
// output whose serialized form the same filters would damage. The store no longer
// filters serialized records (redactPersistedJSON), so that part only matters to
// a caller that does.
func RedactJobOutput(value string) string {
	clean := redactPersistedText(value)
	raw, err := json.Marshal(clean)
	if err != nil || !json.Valid([]byte(redactPersistedText(string(raw)))) {
		return "[REDACTED]"
	}
	return clean
}

func redactPersistedText(value string) string {
	if value == "" {
		return ""
	}
	redacted := bearerTokenPattern.ReplaceAllString(value, "Bearer [REDACTED]")
	for _, pattern := range secretValuePatterns {
		redacted = pattern.ReplaceAllString(redacted, "${1}[REDACTED]")
	}
	return redacted
}

var (
	bearerTokenPattern  = regexp.MustCompile(`(?i)Bearer\s+[^&\s"',}\]]+`)
	secretValuePatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)(X-Amz-Signature=)[^&\s"',}\]]+`),
		regexp.MustCompile(`(?i)(X-Amz-Credential=)[^&\s"',}\]]+`),
		regexp.MustCompile(`(?i)(X-Amz-Security-Token=)[^&\s"',}\]]+`),
		regexp.MustCompile(`(?i)((?:callbackToken|authorization|jwt|token|password|secret)["']?\s*[:=]\s*["']?)[^&\s"',}\]]+`),
	}
)

// sensitiveJSONKey matches the names secretValuePatterns masks in plain text.
var sensitiveJSONKey = regexp.MustCompile(`(?i)(?:callbackToken|authorization|jwt|token|password|secret|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)$`)

// redactPersistedJSON filters the strings inside a JSON document. Filtering the
// serialized text instead can match across an escaped quote and store a record
// that no longer parses, which loses the whole result.
func redactPersistedJSON(value string) string {
	if value == "" {
		return ""
	}
	decoder := json.NewDecoder(strings.NewReader(value))
	decoder.UseNumber()
	var document any
	if !json.Valid([]byte(value)) || decoder.Decode(&document) != nil {
		return redactPersistedText(value)
	}
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(redactJSONValue(document, false)); err != nil {
		return ""
	}
	return strings.TrimSuffix(out.String(), "\n")
}

func redactJSONValue(value any, sensitive bool) any {
	switch typed := value.(type) {
	case map[string]any:
		for key, item := range typed {
			typed[key] = redactJSONValue(item, sensitive || sensitiveJSONKey.MatchString(key))
		}
	case []any:
		for index, item := range typed {
			typed[index] = redactJSONValue(item, sensitive)
		}
	case json.Number:
		if sensitive {
			return "[REDACTED]"
		}
	case string:
		if sensitive && typed != "" {
			return "[REDACTED]"
		}
		return redactPersistedText(typed)
	}
	return value
}

// minGeneratedCredentialLength keeps short words and sample values readable.
const minGeneratedCredentialLength = 20

// credentialRun takes a password with punctuation whole, and stops where quoted
// text, JSON, a shell command or source code would end the value.
const credentialRun = `[^\s\x1b"',&;\\(){}\[\]<>]+`

// terminalColour can sit between a name and its value.
const terminalColour = `(?:\x1b\[[0-9;]*m)*`

// variableReference is a name such as $DEPLOY_TOKEN_V2, not a value.
var variableReference = regexp.MustCompile(`^\$[A-Za-z_][A-Za-z0-9_]*$`)

var commandOutputPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(X-Amz-(?:Signature|Credential|Security-Token)=)([^&\s"',}\]]+)`),
	regexp.MustCompile(`(?i)(\b(?:Bearer|Basic|token)\s+` + terminalColour + `)(` + credentialRun + `)`),
	regexp.MustCompile(`(?i)((?:callbackToken|authorization|jwt|token|password|secret)\\?["']?\s*[:=]\s*` + terminalColour + `\\?["']?)(` + credentialRun + `)`),
}

// RedactCommandOutput masks text in an exec_with_secrets result that looks like
// a generated credential, and reports whether it did. The values the command
// was given are already replaced exactly, so this only backs that up: unlike
// redactPersistedText it leaves names, references and short sample values
// (`token: ${{ secrets.X }}`, `API_TOKEN="x"`) as the command printed them. A
// long value with a letter and a digit is masked even when it is only a path or
// an expression (`secret = config.v2.credentials`).
func RedactCommandOutput(value string) (string, bool) {
	masked := false
	for _, pattern := range commandOutputPatterns {
		value = pattern.ReplaceAllStringFunc(value, func(match string) string {
			parts := pattern.FindStringSubmatch(match)
			if !looksGenerated(parts[2]) {
				return match
			}
			masked = true
			return parts[1] + "[REDACTED]"
		})
	}
	return value, masked
}

func looksGenerated(value string) bool {
	return len(value) >= minGeneratedCredentialLength && !variableReference.MatchString(value) &&
		strings.ContainsFunc(value, unicode.IsDigit) && strings.ContainsFunc(value, unicode.IsLetter)
}
