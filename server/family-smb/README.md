# Pasta Família por SMB

O serviço SMB usa o catálogo Família através do SFTP existente. Liga-se ao endereço local do tablet e exige SMB cifrado e autenticação. O serviço SFTP e as credenciais dos telemóveis são independentes.

Para compilar para o S5e, usa Go 1.27.4 ou posterior e Node.js. Na pasta deste módulo, executa `go mod vendor` e `node patch-transport.cjs`. Com `GOOS=android`, `GOARCH=arm64` e `CGO_ENABLED=0`, executa `go build -mod=vendor -trimpath -tags netgo,osusergo -o eddy-family-smb .`.

O PM2 inicia o serviço se encontrar o binário em `server/runtime/eddy-family-smb` e as configurações privadas em `server/data/family-smb.local.json` e `server/data/family-sftp.local.json`. A configuração SMB tem `host`, `port` e uma `password` própria, de pelo menos 24 caracteres. Usa o mesmo endereço LAN que o SFTP. A unidade Windows requer uma sessão SMB cifrada e a porta configurada.

O SMB permite ler, criar, renomear e apagar ficheiros e pastas. Os novos ficheiros só entram no catálogo depois de o cliente fechar o envio com sucesso. A substituição de um ficheiro existente no mesmo caminho é recusada.
