"""Prepare freshly allocated Windows task directories for the vendor's restricted token."""

from __future__ import annotations

import os
import re
from pathlib import Path


def prepare_managed_workspace(workspace: Path, managed_root: Path | None) -> bool:
    # The configured parent and the allocation naming convention are host-owned.
    if os.name != "nt" or managed_root is None:
        return False
    if workspace.parent != managed_root or not re.fullmatch(
        r"task-[a-zA-Z0-9]{6}", workspace.name
    ):
        return False
    if workspace != workspace.resolve(strict=True):
        raise PermissionError("Redirected task workspace")
    if any(workspace.iterdir()):
        return False

    import win32api
    import win32con
    import win32file
    import win32security as security

    handle = win32file.CreateFile(
        str(workspace),
        win32con.READ_CONTROL | win32con.WRITE_DAC,
        win32file.FILE_SHARE_READ | win32file.FILE_SHARE_WRITE,
        None,
        win32file.OPEN_EXISTING,
        win32file.FILE_FLAG_BACKUP_SEMANTICS | win32file.FILE_FLAG_OPEN_REPARSE_POINT,
        None,
    )
    try:
        attributes = win32file.GetFileInformationByHandle(handle)[0]
        final_path = Path(
            win32file.GetFinalPathNameByHandle(handle, 0).removeprefix("\\\\?\\")
        )
        if (
            final_path != workspace
            or not attributes & win32file.FILE_ATTRIBUTE_DIRECTORY
            or attributes & win32con.FILE_ATTRIBUTE_REPARSE_POINT
        ):
            raise PermissionError("Unexpected task workspace handle")
        descriptor = security.GetSecurityInfo(
            handle,
            security.SE_FILE_OBJECT,
            security.OWNER_SECURITY_INFORMATION | security.DACL_SECURITY_INFORMATION,
        )
        owner = descriptor.GetSecurityDescriptorOwner()
        token = security.OpenProcessToken(
            win32api.GetCurrentProcess(), win32con.TOKEN_QUERY
        )
        try:
            caller = security.GetTokenInformation(token, security.TokenUser)[0]
        finally:
            token.Close()
        if owner != caller:
            raise PermissionError("The Bridge must own its new task workspace")
        acl = descriptor.GetSecurityDescriptorDacl()
        if acl is None:
            return False
        # The vendor sets a DACL and a Low integrity label before spawning its
        # restricted process. Grant the directory owner only these two rights.
        rights = win32con.WRITE_DAC | win32con.WRITE_OWNER
        for index in range(acl.GetAceCount()):
            ace = acl.GetAce(index)
            if (
                ace[0][0] == security.ACCESS_ALLOWED_ACE_TYPE
                and not ace[0][1] & security.INHERIT_ONLY_ACE
                and ace[2] == owner
                and ace[1] & rights == rights
            ):
                return False
        acl.SetEntriesInAcl(
            [
                {
                    "AccessPermissions": rights,
                    "AccessMode": security.GRANT_ACCESS,
                    "Inheritance": 0,
                    "Trustee": {
                        "TrusteeForm": security.TRUSTEE_IS_SID,
                        "TrusteeType": security.TRUSTEE_IS_USER,
                        "Identifier": owner,
                    },
                }
            ]
        )
        security.SetSecurityInfo(
            handle,
            security.SE_FILE_OBJECT,
            security.DACL_SECURITY_INFORMATION,
            None,
            None,
            acl,
            None,
        )
        return True
    finally:
        handle.Close()
