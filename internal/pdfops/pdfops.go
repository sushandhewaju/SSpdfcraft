package pdfops

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"path/filepath"
	"sort"
	"strings"

	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/types"
)

func relaxedConf() *model.Configuration {
	conf := model.NewDefaultConfiguration()
	conf.ValidationMode = model.ValidationRelaxed
	return conf
}

// Optimize performs lossless structural PDF compression and object deduplication.
// If optimization would increase file size, the original input is returned unchanged.
func Optimize(ctx context.Context, data []byte) ([]byte, error) {
	var out bytes.Buffer
	conf := relaxedConf()
	if err := api.Optimize(ctx, bytes.NewReader(data), &out, conf, nil); err != nil {
		return nil, fmt.Errorf("optimize pdf: %w", err)
	}
	if out.Len() > len(data) {
		return bytes.Clone(data), nil
	}
	return out.Bytes(), nil
}

// Repair attempts to rebuild and sanitize a PDF using relaxed validation and full rewrite.
func Repair(ctx context.Context, data []byte) ([]byte, error) {
	var out bytes.Buffer
	conf := relaxedConf()
	conf.ValidateLinks = false
	if err := api.Optimize(ctx, bytes.NewReader(data), &out, conf, nil); err != nil {
		return nil, fmt.Errorf("repair pdf: %w", err)
	}
	return out.Bytes(), nil
}

// EncryptOptions configures AES-256 PDF protection.
type EncryptOptions struct {
	UserPassword  string
	OwnerPassword string
	AllowPrint    bool
	AllowCopy     bool
	AllowModify   bool
}

// Encrypt protects a PDF using AES-256 encryption and permission flags.
func Encrypt(ctx context.Context, data []byte, opts EncryptOptions) ([]byte, error) {
	if opts.UserPassword == "" && opts.OwnerPassword == "" {
		return nil, errors.New("at least one password (user or owner) is required")
	}
	ownerPW := opts.OwnerPassword
	if ownerPW == "" {
		ownerPW = opts.UserPassword
	}
	conf := model.NewAESConfiguration(opts.UserPassword, ownerPW, 256)
	conf.ValidationMode = model.ValidationRelaxed

	perms := model.PermissionsNone
	if opts.AllowPrint {
		perms |= model.PermissionPrintRev2 | model.PermissionPrintRev3
	}
	if opts.AllowCopy {
		perms |= model.PermissionExtract | model.PermissionExtractRev3
	}
	if opts.AllowModify {
		perms |= model.PermissionModify | model.PermissionModAnnFillForm | model.PermissionFillRev3 | model.PermissionAssembleRev3
	}
	conf.Permissions = perms

	var out bytes.Buffer
	if err := api.Encrypt(ctx, bytes.NewReader(data), &out, conf); err != nil {
		return nil, fmt.Errorf("encrypt pdf: %w", err)
	}
	return out.Bytes(), nil
}

// Decrypt removes password protection and restrictions from a PDF.
func Decrypt(ctx context.Context, data []byte, password string) ([]byte, error) {
	var out bytes.Buffer
	conf := relaxedConf()
	conf.UserPW = password
	conf.OwnerPW = password
	if err := api.Decrypt(ctx, bytes.NewReader(data), &out, conf); err != nil {
		if isEncryptionError(err) {
			return nil, errors.New("Incorrect password. Please check the password and try again.")
		}
		return nil, fmt.Errorf("Could not decrypt PDF: %w", err)
	}
	return out.Bytes(), nil
}

// NUp arranges multiple PDF pages onto a single sheet (2, 4, 6, 9, or 16).
func NUp(ctx context.Context, data []byte, n int, border bool, margin int) ([]byte, error) {
	valid := map[int]bool{2: true, 4: true, 6: true, 8: true, 9: true, 12: true, 16: true}
	if !valid[n] {
		return nil, fmt.Errorf("unsupported n-up value %d (use 2, 4, 6, 8, 9, 12, or 16)", n)
	}
	descParts := []string{}
	if border {
		descParts = append(descParts, "border:on")
	} else {
		descParts = append(descParts, "border:off")
	}
	if margin > 0 {
		descParts = append(descParts, fmt.Sprintf("margin:%d", margin))
	}
	desc := strings.Join(descParts, ", ")

	conf := relaxedConf()
	nupConf, err := api.PDFNUpConfig(n, desc, conf)
	if err != nil {
		return nil, fmt.Errorf("nup config: %w", err)
	}

	var out bytes.Buffer
	if err := api.NUp(ctx, bytes.NewReader(data), &out, nil, nil, nupConf, conf); err != nil {
		return nil, fmt.Errorf("nup pdf: %w", err)
	}
	return out.Bytes(), nil
}

// ExtractedImage holds an embedded image extracted from a PDF.
type ExtractedImage struct {
	Filename string `json:"filename"`
	Page     int    `json:"page"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	FileType string `json:"fileType"`
	Size     int    `json:"size"`
	Data     []byte `json:"-"`
}

// ExtractImages extracts all embedded raster images from a PDF.
func ExtractImages(ctx context.Context, data []byte) ([]ExtractedImage, error) {
	conf := relaxedConf()
	rawPages, err := api.ExtractImagesRaw(ctx, bytes.NewReader(data), nil, conf)
	if err != nil {
		// Allow partial extraction if unsupported resources were skipped
		if len(rawPages) == 0 {
			return nil, fmt.Errorf("extract images: %w", err)
		}
	}

	var metaPages []map[int]model.Image
	var metaLoaded bool

	var result []ExtractedImage
	idx := 0
	for pageIdx, pageImgs := range rawPages {
		objNrs := make([]int, 0, len(pageImgs))
		for objNr := range pageImgs {
			objNrs = append(objNrs, objNr)
		}
		sort.Ints(objNrs)

		for _, objNr := range objNrs {
			img := pageImgs[objNr]
			if img.Reader == nil {
				continue
			}
			b, readErr := io.ReadAll(img.Reader)
			if readErr != nil || len(b) == 0 {
				continue
			}
			idx++
			ext := strings.ToLower(strings.TrimPrefix(img.FileType, "."))
			width, height := img.Width, img.Height
			if cfg, fmtName, decErr := image.DecodeConfig(bytes.NewReader(b)); decErr == nil {
				if cfg.Width > 0 && cfg.Height > 0 {
					width = cfg.Width
					height = cfg.Height
				}
				if ext == "" && fmtName != "" {
					ext = strings.ToLower(fmtName)
				}
			}
			if width <= 0 || height <= 0 {
				if !metaLoaded {
					metaLoaded = true
					metaPages, _ = api.Images(ctx, bytes.NewReader(data), nil, conf)
				}
				if pageIdx < len(metaPages) {
					if m, ok := metaPages[pageIdx][objNr]; ok && m.Width > 0 && m.Height > 0 {
						width = m.Width
						height = m.Height
					}
				}
			}
			if ext == "jpeg" {
				ext = "jpg"
			}
			if ext == "" {
				ext = "png"
			}
			pageNr := img.PageNr
			if pageNr == 0 {
				pageNr = pageIdx + 1
			}
			name := fmt.Sprintf("page-%03d-img-%03d.%s", pageNr, idx, ext)
			result = append(result, ExtractedImage{
				Filename: name,
				Page:     pageNr,
				Width:    width,
				Height:   height,
				FileType: ext,
				Size:     len(b),
				Data:     b,
			})
		}
	}
	return result, nil
}

// ZipExtractedImages packages extracted images into an in-memory ZIP archive.
func ZipExtractedImages(images []ExtractedImage) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, img := range images {
		fw, err := zw.Create(filepath.Base(img.Filename))
		if err != nil {
			return nil, err
		}
		if _, err := fw.Write(img.Data); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// InspectResult summarizes PDF structure, metadata, fonts, and validation status.
type InspectResult struct {
	Valid            bool              `json:"valid"`
	ValidationError  string            `json:"validationError,omitempty"`
	FileSize         int               `json:"fileSize"`
	Version          string            `json:"version"`
	PageCount        int               `json:"pageCount"`
	Title            string            `json:"title"`
	Author           string            `json:"author"`
	Subject          string            `json:"subject"`
	Creator          string            `json:"creator"`
	Producer         string            `json:"producer"`
	CreationDate     string            `json:"creationDate"`
	ModificationDate string            `json:"modificationDate"`
	Keywords         []string          `json:"keywords"`
	Encrypted        bool              `json:"encrypted"`
	Linearized       bool              `json:"linearized"`
	Tagged           bool              `json:"tagged"`
	HasForm          bool              `json:"hasForm"`
	HasBookmarks     bool              `json:"hasBookmarks"`
	HasSignatures    bool              `json:"hasSignatures"`
	Watermarked      bool              `json:"watermarked"`
	PageSizes        []string          `json:"pageSizes"`
	Fonts            []string          `json:"fonts"`
	Properties       map[string]string `json:"properties,omitempty"`
}

func isEncryptionError(err error) bool {
	return errors.Is(err, pdfcpu.ErrWrongPassword) ||
		errors.Is(err, pdfcpu.ErrEncrypted) ||
		errors.Is(err, pdfcpu.ErrPermissionDenied) ||
		errors.Is(err, pdfcpu.ErrOwnerPasswordRequired) ||
		errors.Is(err, pdfcpu.ErrMalformedEncryption) ||
		errors.Is(err, pdfcpu.ErrUnsupportedEncryptionFeature)
}

func detectHeaderVersion(data []byte) string {
	limit := min(len(data), 1024)
	idx := bytes.Index(data[:limit], []byte("%PDF-"))
	if idx < 0 {
		return ""
	}
	rest := data[idx+5 : limit]
	end := 0
	for end < len(rest) && ((rest[end] >= '0' && rest[end] <= '9') || rest[end] == '.') {
		end++
	}
	return string(rest[:end])
}

func formatPageDim(dim types.Dim) string {
	return fmt.Sprintf("%.1f × %.1f pt (%.1f × %.1f mm)", dim.Width, dim.Height, dim.Width*25.4/72.0, dim.Height*25.4/72.0)
}

// Inspect analyzes and validates a PDF document.
func Inspect(ctx context.Context, data []byte, filename string, password string) (*InspectResult, error) {
	conf := relaxedConf()
	if password != "" {
		conf.UserPW = password
		conf.OwnerPW = password
	}

	res := &InspectResult{
		FileSize:  len(data),
		Version:   detectHeaderVersion(data),
		PageSizes: []string{},
		Fonts:     []string{},
		Keywords:  []string{},
	}

	valConf := model.NewDefaultConfiguration()
	valConf.ValidationMode = model.ValidationRelaxed
	if password != "" {
		valConf.UserPW = password
		valConf.OwnerPW = password
	}
	if err := api.Validate(ctx, bytes.NewReader(data), valConf, nil); err != nil {
		res.Valid = false
		res.ValidationError = err.Error()
		if isEncryptionError(err) {
			res.Encrypted = true
			if password != "" {
				res.ValidationError = "Incorrect password. Please check the password and try again."
			}
		}
	} else {
		res.Valid = true
	}

	info, err := api.PDFInfo(ctx, bytes.NewReader(data), filename, nil, true, conf)
	if err != nil {
		if isEncryptionError(err) {
			res.Encrypted = true
			if password != "" {
				res.ValidationError = "Incorrect password. Please check the password and try again."
			}
			return res, nil
		}
		return res, fmt.Errorf("inspect pdf: %w", err)
	}

	if dims, dimErr := api.PageDims(ctx, bytes.NewReader(data), conf); dimErr == nil {
		seenDims := map[string]bool{}
		for _, dim := range dims {
			formatted := formatPageDim(dim)
			if !seenDims[formatted] {
				seenDims[formatted] = true
				res.PageSizes = append(res.PageSizes, formatted)
			}
		}
	}

	populateInspectResult(res, info)
	return res, nil
}

func populateInspectResult(res *InspectResult, info *pdfcpu.PDFInfo) {
	if info == nil {
		return
	}
	if info.Version != "" {
		res.Version = info.Version
	}
	res.PageCount = info.PageCount
	res.Title = info.Title
	res.Author = info.Author
	res.Subject = info.Subject
	res.Creator = info.Creator
	res.Producer = info.Producer
	res.CreationDate = info.CreationDate
	res.ModificationDate = info.ModificationDate
	if info.Keywords != nil {
		res.Keywords = info.Keywords
	}
	res.Encrypted = res.Encrypted || info.Encrypted
	res.Linearized = info.Linearized
	res.Tagged = info.Tagged
	res.HasForm = info.Form
	res.HasBookmarks = info.Outlines
	res.HasSignatures = info.Signatures
	res.Watermarked = info.Watermarked
	res.Properties = info.Properties

	if len(res.PageSizes) == 0 {
		seenDims := map[string]bool{}
		for _, dim := range info.Dimensions {
			formatted := formatPageDim(dim)
			if !seenDims[formatted] {
				seenDims[formatted] = true
				res.PageSizes = append(res.PageSizes, formatted)
			}
		}
		if len(res.PageSizes) == 0 && len(info.PageDimensions) > 0 {
			dims := make([]types.Dim, 0, len(info.PageDimensions))
			for dim := range info.PageDimensions {
				dims = append(dims, dim)
			}
			sort.Slice(dims, func(i, j int) bool {
				if dims[i].Width != dims[j].Width {
					return dims[i].Width < dims[j].Width
				}
				return dims[i].Height < dims[j].Height
			})
			for _, dim := range dims {
				formatted := formatPageDim(dim)
				if !seenDims[formatted] {
					seenDims[formatted] = true
					res.PageSizes = append(res.PageSizes, formatted)
				}
			}
		}
	}

	seenFonts := map[string]bool{}
	for _, f := range info.Fonts {
		label := f.Name
		if f.Type != "" {
			label = fmt.Sprintf("%s (%s)", f.Name, f.Type)
		}
		if !seenFonts[label] {
			seenFonts[label] = true
			res.Fonts = append(res.Fonts, label)
		}
	}
}

// DocxPage represents extracted text paragraphs for a single PDF page.
type DocxPage struct {
	PageNumber int      `json:"pageNumber"`
	Lines      []string `json:"lines"`
}

// BuildDocx creates a standards-compliant Microsoft Word (.docx) document from extracted PDF text.
func BuildDocx(title string, pages []DocxPage) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	addFile := func(name, content string) error {
		w, err := zw.Create(name)
		if err != nil {
			return err
		}
		_, err = w.Write([]byte(content))
		return err
	}

	contentTypes := `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`

	rels := `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

	docRels := `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

	styles := `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr>
      <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>
      <w:sz w:val="22"/>
    </w:rPr>
    <w:pPr>
      <w:spacing w:after="120" w:line="276" w:lineRule="auto"/>
    </w:pPr>
  </w:style>
</w:styles>`

	var body strings.Builder
	body.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`)
	body.WriteString(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`)

	escapeXML := func(s string) string {
		var eb bytes.Buffer
		_ = xml.EscapeText(&eb, []byte(s))
		return eb.String()
	}

	for i, page := range pages {
		for _, line := range page.Lines {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" {
				body.WriteString(`<w:p/>`)
				continue
			}
			body.WriteString(`<w:p><w:r><w:t xml:space="preserve">`)
			body.WriteString(escapeXML(trimmed))
			body.WriteString(`</w:t></w:r></w:p>`)
		}
		if i < len(pages)-1 {
			body.WriteString(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`)
		}
	}

	body.WriteString(`<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>`)
	body.WriteString(`</w:body></w:document>`)

	if err := addFile("[Content_Types].xml", contentTypes); err != nil {
		return nil, err
	}
	if err := addFile("_rels/.rels", rels); err != nil {
		return nil, err
	}
	if err := addFile("word/_rels/document.xml.rels", docRels); err != nil {
		return nil, err
	}
	if err := addFile("word/styles.xml", styles); err != nil {
		return nil, err
	}
	if err := addFile("word/document.xml", body.String()); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
