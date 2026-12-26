package pdfops

import (
	"archive/zip"
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"strings"
	"testing"

	"github.com/pdfcpu/pdfcpu/pkg/api"
)

// minimalValidPDF generates a valid 2-page PDF in memory for automated testing.
func minimalValidPDF() []byte {
	var b bytes.Buffer
	b.WriteString("%PDF-1.4\n")
	offsets := make([]int, 7)

	writeObj := func(id int, body string) {
		offsets[id] = b.Len()
		b.WriteString(body)
	}

	writeObj(1, "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
	writeObj(2, "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n")
	writeObj(3, "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 6 0 R >> >> >>\nendobj\n")
	writeObj(4, "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 6 0 R >> >> >>\nendobj\n")
	stream := "BT /F1 18 Tf 72 720 Td (Hello SSpdfcraft) Tj ET"
	writeObj(5, "5 0 obj\n<< /Length 46 >>\nstream\n"+stream+"\nendstream\nendobj\n")
	writeObj(6, "6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n")

	xrefPos := b.Len()
	b.WriteString("xref\n0 7\n0000000000 65535 f \n")
	for i := 1; i <= 6; i++ {
		b.WriteString(pad10(offsets[i]) + " 00000 n \n")
	}
	b.WriteString("trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n")
	b.WriteString(itoa(xrefPos) + "\n%%EOF\n")
	return b.Bytes()
}

func pad10(n int) string {
	s := itoa(n)
	for len(s) < 10 {
		s = "0" + s
	}
	return s
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var digits []byte
	for n > 0 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
		n /= 10
	}
	return string(digits)
}

func TestOptimizeEncryptDecryptInspectNUpRepair(t *testing.T) {
	ctx := context.Background()
	sample := minimalValidPDF()

	info, err := Inspect(ctx, sample, "sample.pdf", "")
	if err != nil {
		t.Fatalf("Inspect failed: %v", err)
	}
	if !info.Valid || info.PageCount != 2 {
		t.Fatalf("expected valid 2-page PDF, got valid=%v pages=%d err=%s", info.Valid, info.PageCount, info.ValidationError)
	}
	if len(info.PageSizes) == 0 || !strings.Contains(info.PageSizes[0], "612.0 × 792.0 pt") {
		t.Fatalf("expected page sizes containing 612.0 × 792.0 pt, got %v", info.PageSizes)
	}

	opt, err := Optimize(ctx, sample)
	if err != nil || !bytes.HasPrefix(opt, []byte("%PDF-")) {
		t.Fatalf("Optimize failed: %v", err)
	}
	if len(opt) > len(sample) {
		t.Fatalf("Optimize returned file bigger than input: got %d > %d", len(opt), len(sample))
	}

	enc, err := Encrypt(ctx, sample, EncryptOptions{
		UserPassword:  "secret123",
		OwnerPassword: "owner456",
		AllowPrint:    true,
		AllowCopy:     false,
		AllowModify:   false,
	})
	if err != nil {
		t.Fatalf("Encrypt failed: %v", err)
	}

	// Inspecting a locked PDF WITHOUT supplying its password must still report Encrypted=true
	lockedInfo, err := Inspect(ctx, enc, "enc.pdf", "")
	if err != nil {
		t.Fatalf("Inspect on locked PDF without password returned error: %v", err)
	}
	if lockedInfo == nil || !lockedInfo.Encrypted {
		t.Fatalf("expected Encrypted=true for locked PDF without password, got %+v", lockedInfo)
	}

	encInfo, err := Inspect(ctx, enc, "enc.pdf", "secret123")
	if err != nil || !encInfo.Encrypted {
		t.Fatalf("expected encrypted PDF info, got err=%v encrypted=%v", err, encInfo != nil && encInfo.Encrypted)
	}
	if len(encInfo.PageSizes) == 0 || !strings.Contains(encInfo.PageSizes[0], "612.0 × 792.0 pt") {
		t.Fatalf("expected page sizes for unlocked inspect, got %v", encInfo.PageSizes)
	}

	dec, err := Decrypt(ctx, enc, "secret123")
	if err != nil {
		t.Fatalf("Decrypt failed: %v", err)
	}
	decInfo, err := Inspect(ctx, dec, "dec.pdf", "")
	if err != nil || decInfo.Encrypted {
		t.Fatalf("expected decrypted PDF, got err=%v encrypted=%v", err, decInfo != nil && decInfo.Encrypted)
	}

	nup, err := NUp(ctx, sample, 2, true, 4)
	if err != nil {
		t.Fatalf("NUp failed: %v", err)
	}
	nupInfo, err := Inspect(ctx, nup, "nup.pdf", "")
	if err != nil || nupInfo.PageCount != 1 {
		t.Fatalf("expected 2-up of 2 pages to produce 1 page, got pages=%d err=%v", nupInfo.PageCount, err)
	}

	rep, err := Repair(ctx, sample)
	if err != nil || !bytes.HasPrefix(rep, []byte("%PDF-")) {
		t.Fatalf("Repair failed: %v", err)
	}
}

func TestBuildDocx(t *testing.T) {
	data, err := BuildDocx("Sample", []DocxPage{
		{PageNumber: 1, Lines: []string{"Hello World", "Line & <2>"}},
		{PageNumber: 2, Lines: []string{"Second page content"}},
	})
	if err != nil {
		t.Fatalf("BuildDocx failed: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("docx is not a valid zip: %v", err)
	}
	foundDoc := false
	for _, f := range zr.File {
		if f.Name == "word/document.xml" {
			foundDoc = true
			rc, err := f.Open()
			if err != nil {
				t.Fatal(err)
			}
			var buf bytes.Buffer
			_, _ = buf.ReadFrom(rc)
			_ = rc.Close()
			if !strings.Contains(buf.String(), "Hello World") || !strings.Contains(buf.String(), "Line &amp; &lt;2&gt;") {
				t.Fatalf("unexpected document.xml: %s", buf.String())
			}
		}
	}
	if !foundDoc {
		t.Fatalf("word/document.xml not found in docx")
	}
}

func TestExtractImagesDimensions(t *testing.T) {
	ctx := context.Background()
	img := image.NewRGBA(image.Rect(0, 0, 48, 32))
	for y := 0; y < 32; y++ {
		for x := 0; x < 48; x++ {
			img.Set(x, y, color.RGBA{R: 15, G: 118, B: 110, A: 255})
		}
	}
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}

	var pdfBuf bytes.Buffer
	if err := api.ImportImages(ctx, nil, &pdfBuf, []io.Reader{bytes.NewReader(jpgBuf.Bytes())}, nil, relaxedConf()); err != nil {
		t.Fatalf("import image into pdf: %v", err)
	}

	extracted, err := ExtractImages(ctx, pdfBuf.Bytes())
	if err != nil {
		t.Fatalf("ExtractImages failed: %v", err)
	}
	if len(extracted) != 1 {
		t.Fatalf("expected 1 extracted image, got %d", len(extracted))
	}
	if extracted[0].Width != 48 || extracted[0].Height != 32 {
		t.Fatalf("expected 48x32 image, got %dx%d", extracted[0].Width, extracted[0].Height)
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(extracted[0].Data))
	if err != nil || cfg.Width != 48 || cfg.Height != 32 {
		t.Fatalf("reopened extracted image invalid: cfg=%+v err=%v", cfg, err)
	}
}

func TestNUpSupportedAndUnsupportedLayouts(t *testing.T) {
	ctx := context.Background()
	sample := minimalValidPDF()

	for _, n := range []int{2, 4, 6, 9, 16} {
		out, err := NUp(ctx, sample, n, true, 6)
		if err != nil {
			t.Fatalf("expected NUp(%d) to succeed, got error: %v", n, err)
		}
		if !bytes.HasPrefix(out, []byte("%PDF-")) {
			t.Fatalf("expected valid PDF output for NUp(%d)", n)
		}
	}

	if _, err := NUp(ctx, sample, 3, true, 6); err == nil {
		t.Fatalf("expected NUp(3) to return an error")
	}
}
