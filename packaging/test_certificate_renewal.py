import hashlib
import os
from pathlib import Path
import runpy
import ssl
import subprocess
import tempfile
import unittest
from unittest import mock


remember_renewal = runpy.run_path(str(Path(__file__).with_name('renew-certificate')))['remember_renewal']
HOST = 'desktop.example.invalid'


def issue_certificate(directory, host, serial, *, key_name='original.key', san=None, eku=True,
                      subject=None):
    key = directory / key_name
    key_args = ['-key', key] if key.exists() else ['-newkey', 'rsa:2048', '-nodes', '-keyout', key]
    eku_args = ['-addext', 'extendedKeyUsage=serverAuth'] if eku else []
    return subprocess.check_output(
        ['/usr/bin/openssl', 'req', '-x509', '-subj', subject or f'/CN={host}', '-days', '1',
         '-set_serial', str(serial), '-addext', f'subjectAltName=DNS:{san or host}',
         *eku_args, *key_args],
        stderr=subprocess.DEVNULL, timeout=8,
    )


def create_authority(directory, name):
    key = directory / f'{name}.key'
    cert = directory / f'{name}.pem'
    subprocess.check_output(
        ['/usr/bin/openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
         '-keyout', key, '-out', cert, '-days', '2', '-subj', f'/CN={name}',
         '-addext', 'basicConstraints=critical,CA:TRUE'],
        stderr=subprocess.DEVNULL, timeout=8,
    )
    return key, cert


def issue_signed_certificate(directory, authority, serial, *, key_name, subject, host,
                             eku=True):
    key = directory / key_name
    csr = directory / f'{key_name}.csr'
    extensions = directory / f'{key_name}.cnf'
    extensions.write_text(
        f'subjectAltName=DNS:{host}\n'
        + ('extendedKeyUsage=serverAuth\n' if eku else '')
        + 'basicConstraints=CA:FALSE\n'
    )
    csr_args = ['-key', key] if key.exists() else ['-newkey', 'rsa:2048', '-nodes', '-keyout', key]
    subprocess.check_output(
        ['/usr/bin/openssl', 'req', '-new', '-subj', subject, '-out', csr, *csr_args],
        stderr=subprocess.DEVNULL, timeout=8,
    )
    ca_key, ca_cert = authority
    return subprocess.check_output(
        ['/usr/bin/openssl', 'x509', '-req', '-in', csr, '-CA', ca_cert, '-CAkey', ca_key,
         '-set_serial', str(serial), '-days', '1', '-extfile', extensions],
        stderr=subprocess.DEVNULL, timeout=8,
    )


class CertificateRenewalTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.directory = Path(folder.name)
        self.saved = self.directory / 'desktop.example.invalid_3389.pem'
        self.original = issue_certificate(self.directory, HOST, 1)
        self.saved.write_bytes(self.original)

    def renew(self, renewal, fingerprint=None):
        der = ssl.PEM_cert_to_DER_cert(renewal.decode('ascii'))
        return remember_renewal(self.saved, self.original, HOST, der,
                                fingerprint or hashlib.sha256(der).hexdigest())

    def test_remembers_a_reissued_certificate_with_the_same_key(self):
        renewal = issue_certificate(self.directory, HOST, 2)
        self.assertNotEqual(renewal, self.original)
        self.assertTrue(self.renew(renewal))
        self.assertEqual(self.saved.read_bytes(), renewal)
        self.assertEqual(self.saved.stat().st_mode & 0o777, 0o600)

    def test_remembers_a_daily_reissue_with_a_new_key_for_the_same_identity(self):
        renewal = issue_certificate(self.directory, HOST, 2, key_name='daily.key')
        self.assertNotEqual(renewal, self.original)
        self.assertTrue(self.renew(renewal))
        self.assertEqual(self.saved.read_bytes(), renewal)

    def test_keeps_the_approved_certificate_if_the_observed_fingerprint_changes(self):
        renewal = issue_certificate(self.directory, HOST, 3)
        self.assertFalse(self.renew(renewal, fingerprint='0' * 64))
        self.assertEqual(self.saved.read_bytes(), self.original)

    def test_rejects_a_different_subject_even_with_the_original_key(self):
        # The impersonation guard: only the approved device identity renews.
        renewal = issue_certificate(self.directory, HOST, 2,
                                    subject='/CN=another.example.invalid')
        self.assertFalse(self.renew(renewal))
        self.assertEqual(self.saved.read_bytes(), self.original)

    def test_device_renewal_accepts_a_new_key_for_the_same_device_and_issuer(self):
        authority = create_authority(self.directory, 'p2p-2026')
        subject = '/CN=device-id/DC=tenant-id'
        first = issue_signed_certificate(self.directory, authority, 1, key_name='first.key',
                                         subject=subject, host=HOST)
        self.saved.write_bytes(first)
        renewal = issue_signed_certificate(self.directory, authority, 2, key_name='second.key',
                                           subject=subject, host=HOST)
        der = ssl.PEM_cert_to_DER_cert(renewal.decode('ascii'))
        self.assertTrue(remember_renewal(self.saved, first, HOST, der,
                                         hashlib.sha256(der).hexdigest()))
        self.assertEqual(self.saved.read_bytes(), renewal)

    def test_device_renewal_rejects_a_different_device_id(self):
        authority = create_authority(self.directory, 'p2p-2026')
        first = issue_signed_certificate(self.directory, authority, 1, key_name='first.key',
                                         subject='/CN=device-id/DC=tenant-id', host=HOST)
        self.saved.write_bytes(first)
        renewal = issue_signed_certificate(self.directory, authority, 2, key_name='second.key',
                                           subject='/CN=other-device/DC=tenant-id', host=HOST)
        der = ssl.PEM_cert_to_DER_cert(renewal.decode('ascii'))
        self.assertFalse(remember_renewal(self.saved, first, HOST, der,
                                          hashlib.sha256(der).hexdigest()))
        self.assertEqual(self.saved.read_bytes(), first)

    def test_device_renewal_rejects_a_different_directory(self):
        authority = create_authority(self.directory, 'p2p-2026')
        first = issue_signed_certificate(self.directory, authority, 1, key_name='first.key',
                                         subject='/CN=device-id/DC=tenant-id', host=HOST)
        self.saved.write_bytes(first)
        renewal = issue_signed_certificate(self.directory, authority, 2, key_name='second.key',
                                           subject='/CN=device-id/DC=other-tenant', host=HOST)
        der = ssl.PEM_cert_to_DER_cert(renewal.decode('ascii'))
        self.assertFalse(remember_renewal(self.saved, first, HOST, der,
                                          hashlib.sha256(der).hexdigest()))
        self.assertEqual(self.saved.read_bytes(), first)

    def test_device_renewal_rejects_a_different_issuer(self):
        first_authority = create_authority(self.directory, 'p2p-2026')
        other_authority = create_authority(self.directory, 'p2p-other')
        subject = '/CN=device-id/DC=tenant-id'
        first = issue_signed_certificate(self.directory, first_authority, 1, key_name='first.key',
                                         subject=subject, host=HOST)
        self.saved.write_bytes(first)
        renewal = issue_signed_certificate(self.directory, other_authority, 2,
                                           key_name='second.key', subject=subject, host=HOST)
        der = ssl.PEM_cert_to_DER_cert(renewal.decode('ascii'))
        self.assertFalse(remember_renewal(self.saved, first, HOST, der,
                                          hashlib.sha256(der).hexdigest()))
        self.assertEqual(self.saved.read_bytes(), first)

    def test_rejects_a_reissue_for_a_different_hostname_even_with_the_same_key(self):
        renewal = issue_certificate(self.directory, HOST, 2, san='different.example.invalid')
        with self.assertRaises(subprocess.CalledProcessError):
            self.renew(renewal)
        self.assertEqual(self.saved.read_bytes(), self.original)

    def test_does_not_replace_an_approval_changed_during_the_probe(self):
        renewal = issue_certificate(self.directory, HOST, 2)
        other_approval = issue_certificate(self.directory, HOST, 3, key_name='another.key')
        self.saved.write_bytes(other_approval)
        self.assertFalse(self.renew(renewal))
        self.assertEqual(self.saved.read_bytes(), other_approval)

    def test_keeps_an_approval_won_after_the_swap_and_reports_no_renewal(self):
        renewal = issue_certificate(self.directory, HOST, 2)
        other_approval = issue_certificate(self.directory, HOST, 3, key_name='another.key')
        replace = os.replace

        def replace_then_approve(source, target, **kwargs):
            replace(source, target, **kwargs)
            if Path(target) == self.saved:
                self.saved.write_bytes(other_approval)

        with mock.patch('os.replace', replace_then_approve):
            self.assertFalse(self.renew(renewal))
        self.assertEqual(self.saved.read_bytes(), other_approval)

    def test_requires_an_explicit_server_authentication_usage(self):
        renewal = issue_certificate(self.directory, HOST, 2, eku=False)
        self.assertFalse(self.renew(renewal))
        self.assertEqual(self.saved.read_bytes(), self.original)

    def test_accepts_the_colon_separated_fingerprint_freerdp_prints(self):
        renewal = issue_certificate(self.directory, HOST, 2)
        der = ssl.PEM_cert_to_DER_cert(renewal.decode('ascii'))
        digest = hashlib.sha256(der).hexdigest()
        coloned = ':'.join(digest[i:i + 2] for i in range(0, len(digest), 2)).upper()
        self.assertTrue(remember_renewal(self.saved, self.original, HOST, der, coloned))
        self.assertEqual(self.saved.read_bytes(), renewal)


if __name__ == '__main__':
    unittest.main()
