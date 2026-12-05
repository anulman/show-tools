# Hosted Runway charts

Generate the hosted data with `node --import tsx ui/runway/projection/build.ts OUTPUT.json`. The build reads the worksheet archives in the registered MusicXML charts and uses the shared notation readers for display marks. It checks the meter and every live chart column against the canonical score before writing.

The offline study projector also accepts its original local capture and binding files. These files are unnecessary for generating the hosted data.
