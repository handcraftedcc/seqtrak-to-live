"""SEQTRAK project importer, a MIDI Remote Script for Ableton Live 12."""

import sys


def create_instance(c_instance):
    """Live calls this when the control surface is chosen in Settings."""
    # Live keeps modules loaded. Dropping them means that choosing the script
    # again picks up an update without a restart.
    for name in list(sys.modules):
        if name.startswith(__name__ + "."):
            del sys.modules[name]
    from .surface import SeqtrakImporter

    return SeqtrakImporter(c_instance)
