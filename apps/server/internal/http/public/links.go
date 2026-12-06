package public

import (
	"context"

	"github.com/opennavo/opennavo/server/gen/publicapi"
	"github.com/opennavo/opennavo/server/internal/domain"
)

func (h *Handler) GetCatalogLinks(ctx context.Context, request publicapi.GetCatalogLinksRequestObject) (publicapi.GetCatalogLinksResponseObject, error) {
	if h.Snapshot == nil {
		return nil, domain.Internal(nil)
	}
	scopedCtx := domain.WithAllCatalogLocales(requestContext(ctx), request.Params.Locales != nil && *request.Params.Locales == "all")
	data, etag, notModified, err := h.Snapshot.LinksIfModified(scopedCtx, request.Params.IfNoneMatch)
	if err != nil {
		return nil, err
	}
	if notModified {
		return publicapi.GetCatalogLinks304Response{Headers: publicapi.GetCatalogLinks304ResponseHeaders{ETag: &etag}}, nil
	}
	body, err := response[publicapi.CatalogLinksResponse](data, nil)
	return publicapi.GetCatalogLinks200JSONResponse{Body: body, Headers: publicapi.GetCatalogLinks200ResponseHeaders{ETag: &etag}}, err
}
