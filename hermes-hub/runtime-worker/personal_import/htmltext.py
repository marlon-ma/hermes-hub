"""Small HTML -> markdown-ish text converter for Google Takeout activity HTML."""

from __future__ import annotations

from html.parser import HTMLParser


class _Converter(HTMLParser):
    _BLOCK_PREFIX = {"h1": "# ", "h2": "## ", "h3": "### ", "h4": "#### ",
                     "h5": "##### ", "h6": "###### "}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._list_stack: list[str] = []
        self._in_pre = False
        self._blockquote = 0

    def _newline(self) -> None:
        if self.parts and not self.parts[-1].endswith("\n"):
            self.parts.append("\n")

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag in self._BLOCK_PREFIX:
            self._newline()
            self.parts.append(self._BLOCK_PREFIX[tag])
        elif tag in ("p", "div", "tr"):
            self._newline()
        elif tag == "br":
            self.parts.append("\n")
        elif tag == "hr":
            self._newline()
            self.parts.append("---\n")
        elif tag in ("ul", "ol"):
            self._list_stack.append(tag)
            self._newline()
        elif tag == "li":
            self._newline()
            marker = "- " if (not self._list_stack or self._list_stack[-1] == "ul") else "1. "
            self.parts.append("  " * max(len(self._list_stack) - 1, 0) + marker)
        elif tag in ("strong", "b"):
            self.parts.append("**")
        elif tag in ("em", "i"):
            self.parts.append("*")
        elif tag == "code" and not self._in_pre:
            self.parts.append("`")
        elif tag == "pre":
            self._in_pre = True
            self._newline()
            self.parts.append("```\n")
        elif tag == "blockquote":
            self._blockquote += 1
            self._newline()
            self.parts.append("> ")

    def handle_endtag(self, tag: str) -> None:
        if tag in ("ul", "ol"):
            if self._list_stack:
                self._list_stack.pop()
            self._newline()
        elif tag in ("strong", "b"):
            self.parts.append("**")
        elif tag in ("em", "i"):
            self.parts.append("*")
        elif tag == "code" and not self._in_pre:
            self.parts.append("`")
        elif tag == "pre":
            self._in_pre = False
            self._newline()
            self.parts.append("```\n")
        elif tag == "blockquote":
            self._blockquote = max(self._blockquote - 1, 0)
            self._newline()
        elif tag in self._BLOCK_PREFIX or tag == "p":
            self._newline()

    def handle_data(self, data: str) -> None:
        if self._in_pre:
            self.parts.append(data)
            return
        text = " ".join(data.split())
        if not text:
            return
        if self.parts and self.parts[-1].endswith("\n") and self._blockquote:
            self.parts.append("> " * self._blockquote)
        self.parts.append(text if not self.parts or self.parts[-1].endswith((" ", "\n", "*", "`", "# ", "- ", ". ", "> ")) else " " + text)

    def text(self) -> str:
        raw = "".join(self.parts)
        lines = [line.rstrip() for line in raw.split("\n")]
        out: list[str] = []
        for line in lines:
            if line == "" and out and out[-1] == "":
                continue
            out.append(line)
        return "\n".join(out).strip()


def html_to_text(fragment: str) -> str:
    converter = _Converter()
    converter.feed(fragment)
    return converter.text()
