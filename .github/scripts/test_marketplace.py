import unittest
from unittest.mock import patch

from marketplace import eligible, source_history, source_url


REPO = "Asherlc/paseo-plugins"
PATH = "plugins/example"
FIRST = "a" * 40
SECOND = "b" * 40
THIRD = "c" * 40


class CandidateTests(unittest.TestCase):
    def test_source_history_is_scoped_and_ordered(self):
        issues = [
            {"number": 1, "body": f"### Source\n\n{source_url(REPO, PATH, FIRST)}"},
            {"number": 3, "body": f"### Source\n\n{source_url('someone/else', PATH, THIRD)}"},
            {"number": 2, "body": f"### Source\n\n{source_url(REPO, PATH, SECOND)}"},
            {"number": 4, "body": f"### Source\n\n{source_url(REPO, 'plugins/other', THIRD)}"},
            {"number": 5, "body": f"### Notes\n\n{source_url(REPO, PATH, THIRD)}"},
        ]
        self.assertEqual(source_history(REPO, issues), {PATH: [SECOND, FIRST], "plugins/other": [THIRD]})

    @patch("marketplace.git")
    def test_new_and_duplicate_revisions_need_no_diff(self, git):
        self.assertTrue(eligible(PATH, FIRST, [], None))
        self.assertFalse(eligible(PATH, FIRST, [FIRST], None))
        git.assert_not_called()

    @patch("marketplace.git")
    def test_unrelated_change_skips_and_shared_change_or_revert_submits(self, git):
        git.return_value = ""
        self.assertFalse(eligible(PATH, THIRD, [SECOND, FIRST], None))
        git.assert_called_once_with("diff", "--name-only", SECOND, THIRD, "--", PATH, "shared")
        git.return_value = "shared/example.ts"
        self.assertTrue(eligible(PATH, THIRD, [SECOND, FIRST], None))

    @patch("marketplace.git")
    def test_approved_pin_prevents_a_duplicate_backfill(self, git):
        git.return_value = ""
        self.assertFalse(eligible(PATH, THIRD, [], FIRST))
        git.assert_called_once_with("diff", "--name-only", FIRST, THIRD, "--", PATH, "shared")


if __name__ == "__main__":
    unittest.main()
