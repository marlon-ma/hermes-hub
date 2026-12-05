"""Resume conversion in both directions."""

from __future__ import annotations

import pathlib
import re
import tempfile
import unittest
import zipfile

from job_hunt import resume

DOCX_XML = (
    '<?xml version="1.0"?><w:document xmlns:w="x"><w:body>'
    '<w:p><w:r><w:t>Marlon Reyes</w:t></w:r></w:p>'
    '<w:p><w:r><w:t>Engineer at </w:t></w:r><w:r><w:t>Hawala</w:t></w:r></w:p>'
    '<w:p/>'
    '<w:p><w:r><w:t>Ran &amp; owned settlement</w:t></w:r></w:p>'
    '</w:body></w:document>'
)


class DocxTest(unittest.TestCase):
    def docx(self, xml: str = DOCX_XML) -> pathlib.Path:
        path = pathlib.Path(tempfile.mkdtemp()) / "resume.docx"
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("word/document.xml", xml)
        return path

    def test_paragraphs_become_lines(self):
        text = resume.docx_to_text(self.docx())
        self.assertIn("Marlon Reyes", text)
        # Runs split mid-sentence in real documents; they must rejoin.
        self.assertIn("Engineer at Hawala", text)

    def test_entities_are_decoded(self):
        self.assertIn("Ran & owned", resume.docx_to_text(self.docx()))

    def test_a_file_that_is_not_a_docx_says_so(self):
        path = pathlib.Path(tempfile.mkdtemp()) / "fake.docx"
        path.write_bytes(b"not a zip")
        with self.assertRaises(resume.ConversionError):
            resume.docx_to_text(path)

    def test_an_unsupported_extension_is_refused(self):
        path = pathlib.Path(tempfile.mkdtemp()) / "resume.pages"
        path.write_text("x")
        with self.assertRaises(resume.ConversionError):
            resume.to_markdown(path)

    def test_markdown_is_read_straight_through(self):
        path = pathlib.Path(tempfile.mkdtemp()) / "resume.md"
        path.write_text("# Hi\n", "utf-8")
        self.assertEqual(resume.to_markdown(path), "# Hi\n")


class PdfTest(unittest.TestCase):
    SAMPLE = (
        "# Marlon Reyes\n\nStaff engineer.\n\n## Experience\n\n"
        "- Built the runtime — end to end, with “care”.\n"
        "- Owned settlement on Postgres.\n"
    )

    def test_the_output_is_a_pdf(self):
        pdf = resume.markdown_to_pdf(self.SAMPLE)
        self.assertTrue(pdf.startswith(b"%PDF-1.4"))
        self.assertTrue(pdf.rstrip().endswith(b"%%EOF"))

    def test_the_xref_offsets_point_at_real_objects(self):
        pdf = resume.markdown_to_pdf(self.SAMPLE)
        start = int(re.search(rb"startxref\s+(\d+)", pdf).group(1))
        self.assertEqual(pdf[start:start + 4], b"xref")
        for offset in re.findall(rb"^(\d{10}) 00000 n", pdf[start:], re.M):
            position = int(offset)
            self.assertRegex(pdf[position:position + 12], rb"^\d+ 0 obj")

    def test_the_page_tree_matches_what_the_pages_point_at(self):
        pdf = resume.markdown_to_pdf(self.SAMPLE)
        parent = re.search(rb"/Parent (\d+) 0 R", pdf).group(1)
        tree = re.search(rb"(\d+) 0 obj\n<< /Type /Pages", pdf).group(1)
        self.assertEqual(parent, tree)

    def test_typographic_characters_survive_as_winansi(self):
        pdf = resume.markdown_to_pdf(self.SAMPLE)
        self.assertIn(b"\x95", pdf)  # bullet
        self.assertIn(b"\x97", pdf)  # em dash
        self.assertIn(b"\x93", pdf)  # left double quote
        self.assertNotIn(b"?", pdf.split(b"stream")[1])

    def test_parentheses_in_the_text_are_escaped(self):
        pdf = resume.markdown_to_pdf("Worked at Acme (formerly Beta)\n")
        self.assertIn(rb"\(formerly Beta\)", pdf)

    def test_a_long_resume_spills_onto_more_pages(self):
        pdf = resume.markdown_to_pdf("\n".join(f"- Line {index}" for index in range(200)))
        pages = int(re.search(rb"/Count (\d+)", pdf).group(1))
        self.assertGreater(pages, 1)
        self.assertEqual(pdf.count(b"/Type /Page /Parent"), pages)

    def test_an_empty_resume_still_produces_a_valid_file(self):
        pdf = resume.markdown_to_pdf("")
        self.assertTrue(pdf.startswith(b"%PDF"))
        self.assertIn(b"/Count 1", pdf)


if __name__ == "__main__":
    unittest.main()
