"""Table-driven cases for markdown → mrkdwn conversion and chunking."""

from __future__ import annotations

import unittest

from slack_format import chunk_mrkdwn, markdown_to_mrkdwn


class MrkdwnConversionTests(unittest.TestCase):
    def test_inline_transform_table(self) -> None:
        cases = [
            ("**bold**", "*bold*"),
            ("__also bold__", "*also bold*"),
            ("*italic*", "_italic_"),
            ("~~gone~~", "~gone~"),
            ("plain text stays", "plain text stays"),
            ("[the Hub](https://hub.example/home)", "<https://hub.example/home|the Hub>"),
            ("# Heading", "*Heading*"),
            ("### Deep heading", "*Deep heading*"),
            ("- item one", "• item one"),
            ("* star item", "• star item"),
            ("  - nested item", "  • nested item"),
            ("a < b & c > d", "a &lt; b &amp; c &gt; d"),
            ("**bold with [link](https://x.example/p)**", "*bold with <https://x.example/p|link>*"),
            # Nested bold-italic degrades gracefully: bold applied first.
            ("***both***", "*_both_*"),
            # Bare URLs are left for Slack to autolink.
            ("see https://x.example/path?a=1", "see https://x.example/path?a=1"),
        ]
        for source, expected in cases:
            with self.subTest(source=source):
                self.assertEqual(markdown_to_mrkdwn(source), expected)

    def test_inline_code_is_untouched(self) -> None:
        self.assertEqual(
            markdown_to_mrkdwn("use `**not bold** <raw>` and **bold**"),
            "use `**not bold** <raw>` and *bold*",
        )

    def test_fenced_code_passes_through_untouched(self) -> None:
        block = "```python\n**kwargs = {'a': 1}\n[x](y) < z\n```"
        self.assertEqual(markdown_to_mrkdwn(f"before **b**\n{block}\nafter"), f"before *b*\n{block}\nafter")

    def test_pipe_table_is_wrapped_in_a_fence(self) -> None:
        table = "| a | b |\n|---|---|\n| 1 | 2 |"
        converted = markdown_to_mrkdwn(f"intro\n{table}\ntail")
        self.assertIn(f"```\n{table}\n```", converted)
        self.assertTrue(converted.startswith("intro\n"))

    def test_multiline_prose_with_heading_and_list(self) -> None:
        source = "## Plan\n- do **this**\n- then [that](https://x.example/q)"
        expected = "*Plan*\n• do *this*\n• then <https://x.example/q|that>"
        self.assertEqual(markdown_to_mrkdwn(source), expected)


class ChunkingTests(unittest.TestCase):
    def test_short_text_is_one_chunk(self) -> None:
        self.assertEqual(chunk_mrkdwn("hello"), ["hello"])

    def test_splits_on_paragraph_boundaries(self) -> None:
        paragraphs = [f"paragraph {i} " + "x" * 90 for i in range(10)]
        text = "\n\n".join(paragraphs)
        chunks = chunk_mrkdwn(text, limit=300)
        self.assertGreater(len(chunks), 1)
        for chunk in chunks:
            self.assertLessEqual(len(chunk), 300)
        # No paragraph was cut mid-way: every paragraph survives intact.
        rejoined = "\n\n".join(chunks)
        for paragraph in paragraphs:
            self.assertIn(paragraph, rejoined)

    def test_fence_is_reopened_with_language_when_split(self) -> None:
        code_lines = "\n".join(f"line_{i} = {i}" for i in range(60))
        text = f"intro\n\n```python\n{code_lines}\n```"
        chunks = chunk_mrkdwn(text, limit=400)
        code_chunks = [chunk for chunk in chunks if "line_" in chunk]
        self.assertGreater(len(code_chunks), 1)
        for chunk in code_chunks:
            self.assertTrue(chunk.lstrip().startswith(("```python", "intro")))
            self.assertTrue(chunk.rstrip().endswith("```"))

    def test_single_code_block_under_limit_stays_whole(self) -> None:
        text = "```\ncode\n```"
        self.assertEqual(chunk_mrkdwn(text, limit=3900), [text])

    def test_cap_appends_truncation_pointer(self) -> None:
        text = "\n\n".join("p" * 350 for _ in range(30))
        chunks = chunk_mrkdwn(text, limit=400, max_chunks=3, hub_link="https://hub.example/home")
        self.assertEqual(len(chunks), 3)
        self.assertIn("<https://hub.example/home|full answer in the Hub>", chunks[-1])
        self.assertLessEqual(len(chunks[-1]), 400)

    def test_cap_without_link_still_says_truncated(self) -> None:
        text = "\n\n".join("p" * 350 for _ in range(30))
        chunks = chunk_mrkdwn(text, limit=400, max_chunks=2)
        self.assertIn("…truncated", chunks[-1])

    def test_oversized_single_paragraph_is_hard_split(self) -> None:
        text = "y" * 1000
        chunks = chunk_mrkdwn(text, limit=300)
        self.assertTrue(all(len(chunk) <= 300 for chunk in chunks))
        self.assertEqual("".join(chunks), text)


if __name__ == "__main__":
    unittest.main()
