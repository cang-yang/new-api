package model

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"

	"github.com/QuantumNous/new-api/constant"
	"github.com/klauspost/compress/zstd"
)

const (
	auditZstd = "db_zstd_v1"
	auditRef  = "db_ref_v1"
	// Independent of today's capture limit: lowering it must not break history.
	maxCompressedAuditInput = 64 << 20
)

// Share bounded workers across concurrent requests. Never share a compression
// dictionary or payload between requests.
var auditEncoder, auditEncoderErr = zstd.NewWriter(nil, zstd.WithEncoderConcurrency(2),
	zstd.WithEncoderLevel(zstd.SpeedFastest), zstd.WithWindowSize(1<<20))
var auditDecoder, auditDecoderErr = zstd.NewReader(nil, zstd.WithDecoderConcurrency(2),
	zstd.WithDecoderMaxMemory(maxCompressedAuditInput), zstd.WithDecodeAllCapLimit(true))

func auditDigest(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

func auditStagePair(stage, source string) bool {
	return stage == "upstream_request" && source == "client_request" ||
		stage == "client_response" && source == "upstream_response"
}

// CreateAuditCapture can reuse only the paired immutable snapshot supplied by
// the current capture. Retain distinct stage, media type and completion flags.
func CreateAuditCapture(blob, paired *AuditBlob) (*AuditBlob, error) {
	if blob.OriginalSize == 0 {
		blob.OriginalSize = int64(len(blob.Body))
	}
	if blob.CreatedAt == 0 {
		blob.CreatedAt = nowMillis()
	}
	blob.Digest = auditDigest(blob.Body)
	blob.StorageBackend, blob.ObjectKey = "db", ""
	row := *blob
	n := len(row.Body)
	if constant.BodyAuditCompactStorage && n >= 1024 {
		switch {
		case paired != nil && paired.Id > 0 && paired.StorageBackend != auditRef &&
			auditStagePair(row.CaptureStage, paired.CaptureStage) && paired.Digest == row.Digest:
			row.StorageBackend, row.ObjectKey = auditRef, strconv.FormatInt(paired.Id, 10)
			row.Body = nil
		case n <= maxCompressedAuditInput && auditEncoderErr == nil && auditDecoderErr == nil:
			if packed := auditEncoder.EncodeAll(row.Body, nil); len(packed) <= n*7/8 {
				row.StorageBackend, row.Body = auditZstd, packed
			}
		}
	}
	row.StoredSize = int64(len(row.Body))
	if err := DB.Create(&row).Error; err != nil {
		return nil, err
	}
	row.Body = blob.Body
	*blob = row
	return blob, nil
}

var errAuditPayload = errors.New("audit payload missing or corrupt")

func (b *AuditBlob) unpack() error {
	if b.StorageBackend != auditZstd {
		return nil
	}
	var header zstd.Header
	if auditDecoderErr != nil || int64(len(b.Body)) != b.StoredSize ||
		header.Decode(b.Body) != nil || !header.HasFCS || header.FrameContentSize > maxCompressedAuditInput {
		return errAuditPayload
	}
	raw, err := auditDecoder.DecodeAll(b.Body, make([]byte, 0, header.FrameContentSize))
	if err != nil || uint64(len(raw)) != header.FrameContentSize || auditDigest(raw) != b.Digest {
		return errAuditPayload
	}
	b.Body = raw
	return nil
}

// Resolve one hop only. A full trace normally already includes both endpoints.
func loadAuditBlobs(ids []int64) (map[int64]AuditBlob, error) {
	blobs := make(map[int64]AuditBlob, len(ids))
	if len(ids) == 0 {
		return blobs, nil
	}
	var rows []AuditBlob
	if err := DB.Where("id IN ?", ids).Find(&rows).Error; err != nil {
		return nil, err
	}
	refs := make(map[int64]int64)
	for _, b := range rows {
		if b.StorageBackend == auditRef {
			id, err := strconv.ParseInt(b.ObjectKey, 10, 64)
			if err != nil || id <= 0 || id >= b.Id {
				return nil, errAuditPayload
			}
			refs[b.Id] = id
		} else if err := b.unpack(); err != nil {
			return nil, err
		}
		blobs[b.Id] = b
	}
	var missing []int64
	for _, id := range refs {
		if _, ok := blobs[id]; !ok {
			missing = append(missing, id)
		}
	}
	if len(missing) > 0 {
		var sources []AuditBlob
		if err := DB.Where("id IN ?", missing).Find(&sources).Error; err != nil {
			return nil, err
		}
		for _, src := range sources {
			if err := src.unpack(); err != nil {
				return nil, err
			}
			blobs[src.Id] = src
		}
	}
	for id, target := range refs {
		b, src := blobs[id], blobs[target]
		if !auditStagePair(b.CaptureStage, src.CaptureStage) || src.StorageBackend == auditRef ||
			b.Digest != src.Digest || src.StorageBackend != auditZstd && auditDigest(src.Body) != b.Digest {
			return nil, errAuditPayload
		}
		b.Body = src.Body
		blobs[id] = b
	}
	for _, id := range missing {
		delete(blobs, id)
	}
	return blobs, nil
}
