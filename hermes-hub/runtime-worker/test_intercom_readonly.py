import ast
import pathlib
import unittest


SERVER_PATH = pathlib.Path(__file__).with_name("intercom_readonly_server.py")


class IntercomReadonlyServerTests(unittest.TestCase):
    def test_only_read_and_search_http_methods_are_present(self):
        tree = ast.parse(SERVER_PATH.read_text())
        literals = {
            node.value
            for node in ast.walk(tree)
            if isinstance(node, ast.Constant) and isinstance(node.value, str)
        }
        self.assertFalse({"PUT", "PATCH", "DELETE"} & literals)
        self.assertIn("GET", literals)
        self.assertIn("POST", literals)

    def test_no_mutating_intercom_tools_are_exposed(self):
        tree = ast.parse(SERVER_PATH.read_text())
        functions = {
            node.name
            for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        }
        forbidden = ("reply", "assign", "tag", "close", "archive", "delete", "update")
        self.assertFalse(
            [name for name in functions if name.startswith("intercom_") and any(word in name for word in forbidden)]
        )


if __name__ == "__main__":
    unittest.main()
