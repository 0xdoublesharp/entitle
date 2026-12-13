# Entitle

- Marketing vs mounted app: [applicationHref and applicationAsset](web/navigation.ts). Server links use [appUrl](packages/shared/app-path.ts) with PUBLIC_ORIGIN.
- Added or moved a file? [sourceFiles](scripts/distribution.ts) checks [the source allowlist](scripts/source-files.txt). Run `node --test tests/distribution.test.ts`.
