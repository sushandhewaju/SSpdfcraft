package pdfops

import (
	"archive/zip"
	"bytes"
	"context"
	"strings"
	"testing"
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
