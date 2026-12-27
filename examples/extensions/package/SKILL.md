# Package health

When the user requests a package health check, use the granted package health
workflow with an empty object. Report missing test and build scripts and count
dependency ranges. The analysis only parses package.json. It does not install
dependencies or execute the scripts it inspects.
