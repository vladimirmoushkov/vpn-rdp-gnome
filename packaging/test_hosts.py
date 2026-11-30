import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


helper = runpy.run_path(str(Path(__file__).with_name('hosts-helper')))
mapping = helper['mapping']
upsert = helper['upsert']
store_hosts = helper['store_hosts']


class HostsTest(unittest.TestCase):
    def test_upsert_removes_conflicts_and_keeps_other_aliases_and_comments(self):
        before = ('# stay\n127.0.0.1 localhost\n10.1.0.8 old-host TEST-DESKTOP # notes\n'
                  '10.1.0.9 test-desktop. # keep\n10.1.0.10 untouched   alias\n')
        expected = ('# stay\n127.0.0.1 localhost\n10.1.0.8\told-host\t# notes\n'
                    '# keep\n10.1.0.10 untouched   alias\n10.1.0.11\ttest-desktop\n')
        address = mapping('Test-Desktop.', '10.1.0.11')
        self.assertEqual(upsert(before, *address), expected)
        self.assertEqual(upsert(expected, *address), expected)

    def test_ipv6_and_rejection_of_invalid_and_special_values(self):
        address = mapping('desktop.example', 'fd00::5')
        before = '# test\r\nfd00:0::5 desktop.example\r\n'
        self.assertEqual(upsert(before, *address), before)
        for host, ip in [('a\nb', '10.0.0.2'), ('localhost', '10.0.0.2'),
                         ('a', '127.0.0.1'), ('a', 'ff02::1'), ('a', 'fd00::1%tun0')]:
            with self.subTest(host=host, ip=ip), self.assertRaises(ValueError):
                mapping(host, ip)

    def test_atomic_install_preserves_mode_and_detects_external_edit(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'hosts'
            target.write_text('original\n')
            target.chmod(0o640)
            info = target.stat()
            with patch.dict(store_hosts.__globals__, {'HOSTS': target}):
                store_hosts('new\n', info, {})
                self.assertEqual(target.read_text(), 'new\n')
                self.assertEqual(target.stat().st_mode & 0o777, 0o640)
                with self.assertRaisesRegex(ValueError, 'changed during the update'):
                    store_hosts('stale\n', info, {})
                self.assertEqual(target.read_text(), 'new\n')


if __name__ == '__main__':
    unittest.main()
