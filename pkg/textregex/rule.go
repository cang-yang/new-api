// Package textregex executes the bounded replacement and extraction rules
// shared by channel filters, preset scripts and draft review.
package textregex

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/dlclark/regexp2/v2"
)

type Rule struct {
	Pattern      *regexp2.Regexp
	Global       bool
	ReplaceBy    string
	TrimStrings  []string
	Extract      bool
	MissingEmpty bool
	MissingError bool
	TrimCapture  bool
}

var presetRegexCapture = regexp.MustCompile(`\$(\d+)|\$<([^>]+)>`)
var ErrRequiredMatch = errors.New("required text rule did not match")

func (r Rule) Replace(value string, limit int) (string, error) {
	return r.ReplaceCounting(value, limit, nil)
}

// ReplaceCounting optionally counts matches in the same bounded pass. A
// replacement can be identical to its input, or a miss can clear an extract.
func (r Rule) ReplaceCounting(value string, limit int, matches *int) (string, error) {
	// Check every append, including individual captures: checking the final
	// result after ReplaceFunc allows a small response to allocate gigabytes.
	if len(value) > limit {
		return "", errors.New("embedded regex input exceeds size limit")
	}
	deadline := time.Now().Add(200 * time.Millisecond)
	workRemaining := 64 << 20
	var result strings.Builder
	previous := 0
	match, err := r.Pattern.FindStringMatch(value)
	if err == nil && match == nil && r.MissingError {
		return "", ErrRequiredMatch
	}
	if err == nil && match == nil && r.Extract {
		if r.MissingEmpty {
			return "", nil
		}
		return value, nil
	}
	for count := 0; match != nil && err == nil; count++ {
		if count >= 100000 || time.Now().After(deadline) {
			return "", errors.New("embedded regex execution limit exceeded")
		}
		start, length := match.ByteRange()
		if matches != nil {
			*matches++
		}
		if !r.Extract {
			if err := appendText(limit, &result, value[previous:start]); err != nil {
				return "", err
			}
		}
		previous = start + length
		replacement := r.ReplaceBy
		for replacement != "" {
			workRemaining -= len(replacement)
			if workRemaining < 0 || time.Now().After(deadline) {
				return "", errors.New("embedded regex execution limit exceeded")
			}
			location := presetRegexCapture.FindStringIndex(replacement)
			if location == nil {
				if err := appendText(limit, &result, replacement); err != nil {
					return "", err
				}
				break
			}
			if err := appendText(limit, &result, replacement[:location[0]]); err != nil {
				return "", err
			}
			token := replacement[location[0]:location[1]]
			replacement = replacement[location[1]:]
			capture := ""
			var group *regexp2.Group
			if strings.HasPrefix(token, "$<") {
				group = match.GroupByName(token[2 : len(token)-1])
			} else if index, err := strconv.Atoi(token[1:]); err == nil {
				group = match.GroupByNumber(index)
			}
			if group != nil {
				captureStart, captureLength := group.ByteRange()
				capture = value[captureStart : captureStart+captureLength]
			}
			if r.TrimCapture {
				capture = strings.TrimSpace(capture)
			}
			for _, trim := range r.TrimStrings {
				if trim != "" {
					workRemaining -= len(capture) + len(trim)
					if workRemaining < 0 || time.Now().After(deadline) {
						return "", errors.New("embedded regex execution limit exceeded")
					}
					capture = strings.ReplaceAll(capture, trim, "")
				}
			}
			if err := appendText(limit, &result, capture); err != nil {
				return "", err
			}
		}
		if !r.Global {
			break
		}
		match, err = r.Pattern.FindNextMatch(match)
	}
	if err != nil {
		// regexp2 errors include input text and patterns; never expose those in logs.
		return "", errors.New("embedded regex matching failed or timed out")
	}
	if !r.Extract {
		if err := appendText(limit, &result, value[previous:]); err != nil {
			return "", err
		}
	}
	return result.String(), nil
}

func appendText(limit int, output *strings.Builder, value string) error {
	if len(value) > limit-output.Len() {
		return errors.New("embedded regex output exceeds size limit")
	}
	output.WriteString(value)
	return nil
}
