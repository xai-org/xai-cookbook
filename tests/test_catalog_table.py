import unittest

import yaml

from catalog.build import render_catalog


class CatalogTableTest(unittest.TestCase):
    def test_block_scalars_and_pipes_stay_in_their_cells(self):
        fields = yaml.safe_load("""\
title: |
  Voice |
  Chat
description: >
  Compare A | B
  with X | Y.
""")
        example = {
            **fields,
            "slug": "voice-chat",
            "type": "recipe",
            "level": "beginner",
            "code": {"python": "python"},
        }

        self.assertEqual(
            render_catalog([example]).splitlines()[-1],
            r"| [Voice \| Chat](examples/voice-chat/) | Compare A \| B with X \| Y. "
            r"| Beginner | [Python](examples/voice-chat/python/) |",
        )
