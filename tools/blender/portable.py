"""Keep workstation-specific paths out of release scenes."""

import bpy


def portable():
    # The factory Shading workspace remembers the builder's home directory,
    # even after all image paths have been packed.
    for screen in bpy.data.screens:
        for area in screen.areas:
            for space in area.spaces:
                if space.type == "FILE_BROWSER" and space.params is not None:
                    # Blender writes the entire fixed-size buffer, including
                    # bytes beyond the new path's null terminator.
                    space.params.directory = b"/" * max(2, len(space.params.directory))
                    space.params.directory = b"//"
    bpy.context.preferences.filepaths.save_version = 0
