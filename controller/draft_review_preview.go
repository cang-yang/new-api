package controller

import (
	"context"
	"errors"
	"net/http"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/pkg/draftreview"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/gin-gonic/gin"
)

// PreviewDraftReview uses only the supplied synthetic replies. No channel lookup,
// request logging, billing or model dispatch is needed to test delivery rules.
func PreviewDraftReview(c *gin.Context) {
	type sample struct {
		Text        string  `json:"text"`
		BeforeRegex *string `json:"before_regex"`
		Status      int     `json:"status"`
	}
	var q struct {
		Config draftreview.Config `json:"config"`
		Draft  sample             `json:"draft"`
		Review *sample            `json:"review"`
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 4*draftreview.TextLimit)
	if err := c.ShouldBindJSON(&q); err != nil {
		c.JSON(400, gin.H{"success": false, "message": "Invalid preview input"})
		return
	}
	for _, s := range []*sample{&q.Draft, q.Review} {
		if s != nil && (len(s.Text) > draftreview.TextLimit || s.BeforeRegex != nil && len(*s.BeforeRegex) > draftreview.TextLimit || (s.Status != 0 && (s.Status < 200 || s.Status > 599))) {
			c.JSON(400, gin.H{"success": false, "message": "Invalid preview sample"})
			return
		}
	}
	p, err := draftreview.Compile(q.Config)
	if err != nil {
		c.JSON(400, gin.H{"success": false, "message": err.Error()})
		return
	}
	var material string
	needsReview := false
	r, runErr := p.Run(c.Request.Context(), func(_ context.Context, stage draftreview.Stage, m string) (draftreview.Reply, *draftreview.Failure) {
		s := &q.Draft
		if stage == draftreview.Review {
			material = m
			s = q.Review
			if s == nil {
				needsReview = true
				return draftreview.Reply{}, &draftreview.Failure{Cause: errors.New("no review sample"), Terminal: true}
			}
		}
		if s.Status >= 300 {
			return draftreview.Reply{}, &draftreview.Failure{Cause: errors.New(http.StatusText(s.Status)), Status: s.Status, Retryable: operation_setting.ShouldRetryByStatusCode(s.Status) && !operation_setting.IsAlwaysSkipRetryStatusCode(s.Status)}
		}
		return draftreview.Reply{Text: s.Text, BeforeRegex: s.BeforeRegex}, nil
	})
	if needsReview {
		r.Outcome = "awaiting_review"
		r.Attempts = r.Attempts[:len(r.Attempts)-1]
	}
	data := gin.H{"result": r, "material": material}
	if d := r.Decision; d != nil {
		data["candidate"] = d.Candidate
		if d.End > d.Start && d.End <= len(d.Source) && (d.Reason == "review" || d.Reason == "conditions_not_met") {
			data["excerpt"] = gin.H{"before": d.Source[:d.Start], "selected": d.Source[d.Start:d.End], "after": d.Source[d.End:]}
		}
	}
	if runErr != nil && !needsReview {
		data["reason"] = runErr.Error()
	}
	common.ApiSuccess(c, data)
}
