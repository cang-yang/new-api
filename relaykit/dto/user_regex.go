package dto

import (
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/dlclark/regexp2/v2"
)

// UserRegex preserves existing Go expressions and their capture numbering.
// Advanced patterns use the same time-limited engine as channel text rules.
type UserRegex struct {
	fast     *regexp.Regexp
	advanced *regexp2.Regexp
}

// CompileUserRegex accepts plain patterns and /pattern/gimsu. Slash syntax
// opts into JS semantics. A single leading slash can still be a literal path.
func CompileUserRegex(pattern string, ignoreCase bool) (*UserRegex, error) {
	if strings.HasPrefix(pattern, "/") && strings.LastIndexByte(pattern, '/') > 0 {
		flags := pattern[strings.LastIndexByte(pattern, '/')+1:]
		if ignoreCase && !strings.Contains(flags, "i") {
			pattern += "i"
		}
		re, _, err := CompileTextRegex(pattern)
		if err != nil {
			return nil, err
		}
		return &UserRegex{advanced: re}, nil
	}
	if ignoreCase {
		pattern = "(?i:" + pattern + ")"
	}
	return CompileRawRegex(pattern)
}

// CompileRawRegex keeps literal slashes in routing patterns (such as /v1/chat).
func CompileRawRegex(pattern string) (*UserRegex, error) {
	if re, err := regexp.Compile(pattern); err == nil {
		return &UserRegex{fast: re}, nil
	}
	// Don't reinterpret a leading slash here. The wrapper is noncapturing.
	re, _, err := CompileTextRegex("(?:" + pattern + ")")
	if err != nil {
		return nil, err
	}
	return &UserRegex{advanced: re}, nil
}

func (r *UserRegex) HasGroup(group int) bool {
	if r.fast != nil {
		return group >= 0 && group <= r.fast.NumSubexp()
	}
	return slices.Contains(r.advanced.GetGroupNumbers(), group)
}

var errUserRegexLimit = errors.New("regular expression failed or exceeded its execution limit")

func (r *UserRegex) MatchString(text string) (bool, error) {
	if r.fast != nil {
		return r.fast.MatchString(text), nil
	}
	ok, err := r.advanced.MatchString(text)
	if err != nil {
		return false, errUserRegexLimit
	}
	return ok, nil
}

// Matches is for optional routing predicates: no route is selected on error.
func (r *UserRegex) Matches(text string) bool {
	ok, err := r.MatchString(text)
	return err == nil && ok
}

// Ranges returns byte offsets, even for lookbehind and non-ASCII text.
// A nonparticipating optional group is represented by [-1,-1].
func (r *UserRegex) Ranges(text string, group, limit int) ([][2]int, error) {
	if !r.HasGroup(group) || limit < 1 || limit > 2 {
		return nil, errors.New("invalid capture selection")
	}
	var ranges [][2]int
	if r.fast != nil {
		for _, loc := range r.fast.FindAllStringSubmatchIndex(text, limit) {
			ranges = append(ranges, [2]int{loc[2*group], loc[2*group+1]})
		}
		return ranges, nil
	}
	match, err := r.advanced.FindStringMatch(text)
	for match != nil && err == nil {
		bounds := [2]int{-1, -1}
		if g := match.GroupByNumber(group); g != nil && len(g.Captures) > 0 {
			start, n := g.ByteRange()
			bounds = [2]int{start, start + n}
		}
		ranges = append(ranges, bounds)
		if len(ranges) == limit {
			break
		}
		match, err = r.advanced.FindNextMatch(match)
	}
	if err != nil {
		return nil, errUserRegexLimit
	}
	return ranges, nil
}

// Extract keeps legacy group 1 when present. Zero-group patterns such as
// (?<=<game>)[\s\S]*?(?=</game>) select the whole match.
func (r *UserRegex) Extract(text string) (string, bool, error) {
	group := 0
	if r.HasGroup(1) {
		group = 1
	}
	loc, err := r.Ranges(text, group, 1)
	if err != nil || len(loc) == 0 {
		return "", false, err
	}
	if loc[0][0] < 0 {
		return "", true, nil
	}
	return text[loc[0][0]:loc[0][1]], true, nil
}
