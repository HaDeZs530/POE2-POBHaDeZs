# Keeps this PC's bridge token in Windows Credential Manager, under the signed-in Windows user.
#   credential.ps1 read     writes the stored JSON to standard output; exit code 2 when there is none
# setup.ps1 dot-sources this file to use the functions directly.
param([string]$Action)

$CredentialName = "PoB Codex link"

if (-not ("PobCodexLink.Credentials" -as [type])) {
	Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace PobCodexLink {
	public static class Credentials {
		[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
		private struct CREDENTIAL {
			public uint Flags;
			public uint Type;
			public string TargetName;
			public string Comment;
			public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
			public uint CredentialBlobSize;
			public IntPtr CredentialBlob;
			public uint Persist;
			public uint AttributeCount;
			public IntPtr Attributes;
			public string TargetAlias;
			public string UserName;
		}

		private const uint Generic = 1;
		private const uint ThisComputerOnly = 2;
		private const int NotFound = 1168;

		[DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
		private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);
		[DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
		private static extern bool CredWrite(ref CREDENTIAL credential, uint flags);
		[DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
		private static extern bool CredDelete(string target, uint type, uint flags);
		[DllImport("advapi32.dll")]
		private static extern void CredFree(IntPtr buffer);

		public static string Read(string target) {
			IntPtr pointer;
			if (!CredRead(target, Generic, 0, out pointer)) {
				int error = Marshal.GetLastWin32Error();
				if (error == NotFound) return null;
				throw new Win32Exception(error);
			}
			try {
				CREDENTIAL credential = (CREDENTIAL)Marshal.PtrToStructure(pointer, typeof(CREDENTIAL));
				byte[] blob = new byte[credential.CredentialBlobSize];
				Marshal.Copy(credential.CredentialBlob, blob, 0, blob.Length);
				return Encoding.UTF8.GetString(blob);
			} finally {
				CredFree(pointer);
			}
		}

		public static void Write(string target, string user, string value) {
			byte[] blob = Encoding.UTF8.GetBytes(value);
			CREDENTIAL credential = new CREDENTIAL();
			credential.Type = Generic;
			credential.TargetName = target;
			credential.UserName = user;
			credential.Persist = ThisComputerOnly;
			credential.CredentialBlobSize = (uint)blob.Length;
			credential.CredentialBlob = Marshal.AllocHGlobal(blob.Length);
			try {
				Marshal.Copy(blob, 0, credential.CredentialBlob, blob.Length);
				if (!CredWrite(ref credential, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
			} finally {
				Marshal.FreeHGlobal(credential.CredentialBlob);
			}
		}

		public static void Delete(string target) {
			if (!CredDelete(target, Generic, 0)) {
				int error = Marshal.GetLastWin32Error();
				if (error != NotFound) throw new Win32Exception(error);
			}
		}
	}
}
"@
}

if ($Action -eq "read") {
	$stored = [PobCodexLink.Credentials]::Read($CredentialName)
	if (-not $stored) { exit 2 }
	[Console]::Out.Write($stored)
	exit 0
}
